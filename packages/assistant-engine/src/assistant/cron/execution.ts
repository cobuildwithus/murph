import { prepareClinicalReview } from './clinical-change.js'
import { clinicalChangeDeliveryKey, CLINICAL_TEXT_TRANSPORT_BLOCK } from '@murphai/hosted-execution/clinical-records-boundary'
import { randomUUID } from 'node:crypto'
import {
  parseAutomationSupportSeriesTag,
  type AutomationContextReference,
  type AutomationRoute,
} from '@murphai/contracts'
import {
  archiveAutomationIfActiveUntilElapsed,
  isVaultError,
  patchAutomation,
  pauseAutomationForUnavailableRoute,
  splitAutomationAvailabilityConflictBlock,
  stripAutomationAvailabilityConflictEvidenceForProvider,
} from '@murphai/core'
import {
  isHostedRuntimeProcessEnv,
} from '@murphai/hosted-execution/env'
import type {
  HostedRuntimeGroupEmailScheduledAuthority,
  HostedRuntimeScheduledAutomationAuthority,
} from '@murphai/hosted-execution/runtime-control'
import type {
  HostedRuntimeLinqDeliveryBlockCode,
  HostedRuntimeLinqDeliveryPosture,
} from '@murphai/hosted-execution/routes'
import {
  type AutomationQueryRecord,
} from '@murphai/query'
import {
  assistantCronJobSchema,
  assistantCronRunRecordSchema,
  type AssistantCronJob,
  type AssistantCronRunRecord,
  type AssistantCronRunOutcome,
  type AssistantCronTrigger,
  type AssistantOutboxIntent,
} from '@murphai/operator-config/assistant-cli-contracts'
import { VaultCliError } from '@murphai/operator-config/vault-cli-errors'
import {
  sendAssistantNotificationLocal,
  type AssistantNotificationResult,
  type AssistantNotificationTurnPolicy,
} from '../../assistant-service.js'
import { ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG } from '../automation-tags.js'
import { buildAssistantAutomationTurnEnvelope } from '../automation/turn-envelope.js'
import { describeAssistantAutoReplyFailure } from '../automation/failure-observability.js'
import {
  computeAssistantAutomationRetryAt,
  type AssistantRunEvent,
} from '../automation/shared.js'
import {
  appendAssistantHostedDynamicContextPrompt,
  scopeAssistantAutomationToolToRoute,
  type AssistantExecutionContext,
} from '../execution-context.js'
import {
  buildMurphManagedJournalCalendarWindowInstructions,
  isRetiredMurphManagedAutomationId,
  isRecognizedMurphOnboardingFollowupAutomation,
  MURPH_MANAGED_AUTOMATION_ROUTE_UNAVAILABLE_TAG,
  MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
  MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
  resolveMurphManagedAutomationOwnerScope,
  resolveMurphManagedMaintenancePolicy,
  type MurphManagedMaintenancePolicy,
} from '../managed-automations.js'
import {
  isAssistantOnboardingStateReadError,
  readAssistantOnboardingState,
} from '../onboarding-state.js'
import {
  isCurrentMurphOnboardingFollowupAutomation,
} from '../onboarding-followup-automation.js'
import {
  runOnboardingGoalCheckinAuthorityPrecondition,
} from '../onboarding-goal-checkin-automation.js'
import { canSkipManagedAutomaticMealCloseout } from '../automatic-meal-closeout-eligibility.js'
import { canSkipManagedJournalConnectedContext } from '../journal-connected-context-eligibility.js'
import { evaluateManagedMaintenanceConsolidationEligibility } from '../maintenance-consolidation-eligibility.js'
import { prepareJournalConnectedContext, type PreparedJournalContext } from '../journal-connected-context-prepare.js'
import { MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID } from '../managed-automations.js'
import { recordAssistantRuntimeIssueInputsBestEffort, resolveAssistantDiagnosticsPolicy } from '../issue-reporting.js'
import {
  buildAssistantLinqDeliveryPosturePrompt,
} from '../linq-delivery-posture.js'
import {
  findAssistantGroupEmailParentIntent,
} from '../group-email-outbox.js'
import {
  runExperimentLifecycleDeliveryAuthorityPrecondition,
  runExperimentLifecycleOutcomePrecondition,
} from '../experiment-support-automations.js'
import {
  assistantDeliveryErrorPreventsFreshIntentRetry,
  isAssistantOutboxRetryableError,
  normalizeAssistantDeliveryError,
  markAssistantOutboxIntentMirrorTerminalById,
  type AssistantOutboxDispatchMode,
} from '../outbox.js'
import type { AssistantProviderServiceTier } from '../providers/types.js'
import type {
  AssistantDeliveryOutcome,
  AssistantDeviceActivityOccurrence,
  AssistantTurnEnvironment,
} from '../service-contracts.js'
import type { AssistantProviderTraceEvent } from '../provider-traces.js'
import { errorMessage, normalizeNullableString } from '../shared.js'
import {
  resolveAssistantStatePaths,
  type AssistantStatePaths,
} from '../store/paths.js'
import { withAssistantCronWriteLock } from './locking.js'
import {
  buildAssistantCronHostedDeliveryIdempotency,
  buildAssistantCronNotificationDedupeToken,
} from './notification-delivery.js'
import {
  ASSISTANT_CRON_RECURRING_REMINDER_CONVERSATION_INSTRUCTIONS,
  ASSISTANT_CRON_RECURRING_REMINDER_REPEATING_DAILY_INSTRUCTIONS,
  ASSISTANT_CRON_RECURRING_REMINDER_SINGLE_DAILY_TIME_INSTRUCTIONS,
} from './recurring-reminder-conversation.js'
import {
  readAssistantCronCanonicalRuntimeStore,
  writeAssistantCronCanonicalRuntimeStore,
  findAssistantCronCanonicalRuntimeRecord,
  removeAssistantCronCanonicalRuntimeRecord,
  upsertAssistantCronCanonicalRuntimeRecord,
  type AssistantCronCanonicalRuntimeRecord,
  type AssistantCronCanonicalRuntimeStore,
} from './runtime-state.js'
import { runScheduledLogCronJob } from './scheduled-log.js'
import { assistantCronScheduleHasSingleDailyTime } from './schedule.js'
import {
  buildAssistantDeviceActivityDeliveryIdempotencyKey,
  readAssistantDeviceActivityCronJobMetadata,
} from '../device-activity-cron-tags.js'
import {
  readAssistantDeviceActivityParentAutomation,
  resolveAssistantDeviceActivityParentValidity,
} from '../device-activity-parent-automation.js'
import {
  archiveCanonicalAssistantCronSourceIfOccurrenceCurrent,
  buildVisibleLocalAssistantCronStore,
  hasAssistantCronExtendedRetryWindow,
  isAssistantCronNotificationOccurrenceFresh,
  isCanonicalAssistantCronNotificationOccurrenceDeliverable,
  isCanonicalAssistantCronSourceEnabled,
  automationContinuityUsesSessionPin,
  listCanonicalAssistantCronRecords,
  projectCanonicalAssistantCronJob,
  type CanonicalAssistantCronJobRecord,
  type CanonicalAutomationAssistantCronJobRecord,
  resolveCanonicalAssistantCronJobId,
  resolveCanonicalAssistantCronOccurrenceAt,
  resolveCanonicalRuntimeState,
  type ResolvedAssistantCronJob,
} from './canonical-jobs.js'
import {
  appendAssistantCronRun,
  buildAssistantCronTarget,
  isAssistantCronJobDue,
  type AssistantCronStore,
  readAssistantCronStore,
  resolveAssistantCronJobIndex,
  sortAssistantCronJobs,
  writeAssistantCronStore,
} from './store.js'
import {
  resolveAssistantCronFailureBackoffMs,
  resolveAssistantCronNextRunAfterSuccess,
} from './finalization.js'
import {
  resolveAssistantCronNotificationDeliveryRoute,
  validateAssistantCronDeliveryTarget,
} from './targets.js'

const ASSISTANT_CRON_RUN_SCHEMA = 'murph.assistant-cron-run.v1'
const ASSISTANT_CRON_MAX_RESPONSE_LENGTH = 4_000
const ASSISTANT_CRON_NOTIFICATION_EXPIRED_ERROR =
  'Assistant cron notification expired before delivery.'
const ASSISTANT_CRON_BACKGROUND_MAINTENANCE_YIELD_POLL_MS = 250
const ASSISTANT_CRON_BACKGROUND_MAINTENANCE_NON_REPLAYABLE_WORK_ERROR =
  'Assistant background maintenance stopped after provider work; occurrence consumed to avoid replay.'
const ASSISTANT_CRON_MANAGED_OWNER_SCOPE_MISMATCH_ERROR =
  'Managed automation owner no longer matches the live delivery route.'
const HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH =
  'HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH'
const HOSTED_LINQ_GROUP_ROUTE_ORPHANED =
  'HOSTED_LINQ_GROUP_ROUTE_ORPHANED'
const HOSTED_THREAD_ROUTE_EGRESS_UNAUTHORIZED =
  'HOSTED_THREAD_ROUTE_EGRESS_UNAUTHORIZED'
const ASSISTANT_CRON_MANAGED_AUTOMATION_RETIRED_ERROR =
  'Managed automation has been retired.'
const ASSISTANT_CRON_FOREGROUND_YIELDED_ERROR =
  'Assistant cron yielded to fresh foreground input.'
const ASSISTANT_DEVICE_ACTIVITY_AUTHORITY_STALE_ERROR =
  'Device activity occurrence skipped because its parent listener is no longer authorized.'
const ASSISTANT_CRON_ONBOARDING_OPEN_RESEARCH_SKIP_ERROR =
  'Assistant cron research-oriented managed automation skipped because assistant onboarding is open.'
const ASSISTANT_CRON_ONBOARDING_UNREADABLE_RESEARCH_SKIP_ERROR =
  'Assistant cron research-oriented managed automation skipped because assistant onboarding state could not be read.'
const ASSISTANT_CRON_ONBOARDING_FOLLOWUP_COMPLETED_ERROR =
  'Assistant onboarding follow-up skipped because onboarding is completed.'
const ASSISTANT_CRON_ONBOARDING_FOLLOWUP_RECONCILIATION_REQUIRED_ERROR =
  'Assistant onboarding follow-up predecessor is waiting for managed reconciliation.'
const MURPH_RESEARCH_ORIENTED_MANAGED_AUTOMATION_IDS = new Set([
  MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
  MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
])
// The wrapper adds facts about this run after the saved instructions. How a
// scheduled turn behaves and when it skips is stated once, in the scheduled
// prompt's execution context (system-prompt.ts).
export const ASSISTANT_CRON_RUN_FACTS_HEADING =
  'Run facts (engine-supplied; they describe this run and grant no permission to change records):'
export const ASSISTANT_CRON_INDEPENDENT_AUTOMATION_AUTHORITY_INSTRUCTIONS =
  '- Requested automation: the member or room asked for this, and it stands on its own. A related plan or experiment ending does not cancel it unless the saved instructions make that a skip condition.'
// Hosted cron turns are off the user hotpath, so clean first runs prefer the
// OpenAI flex tier (~50% token cost). The Codex provider boundary validates
// route support and bounds flex execution with a deadline; failures land in the
// normal cron backoff (30s first retry). Extended-window managed updates get five
// Flex attempts; ordinary reminders fall back after one. Private maintenance
// stays on Flex.

interface DueAssistantCronCandidate {
  canonicalEntry?: {
    job: AssistantCronJob
    runtimeState: AssistantCronCanonicalRuntimeRecord
    source: CanonicalAssistantCronJobRecord
  }
  job: AssistantCronJob
  localJob?: AssistantCronJob
}

export interface AssistantCronRuntimeScopeInput {
  executionContext?: AssistantExecutionContext | null
  turnEnvironment?: AssistantTurnEnvironment | null
}

export interface AssistantCronRunnableProjectionInput
  extends AssistantCronRuntimeScopeInput {
  shouldYieldBackgroundMaintenance?: (() => boolean) | null
}

export interface RunnableAssistantCronCanonicalEntry {
  job: AssistantCronJob
  runtimeState: AssistantCronCanonicalRuntimeRecord
  runtimeStatePresent: boolean
  source: CanonicalAssistantCronJobRecord
}

export interface RunnableAssistantCronJobProjection {
  canonicalEntries: RunnableAssistantCronCanonicalEntry[]
  jobs: AssistantCronJob[]
  visibleLocalStore: ReturnType<typeof buildVisibleLocalAssistantCronStore>
  yieldDeferredBackgroundMaintenanceEntries: RunnableAssistantCronCanonicalEntry[]
}

const ASSISTANT_CRON_BACKGROUND_MAINTENANCE_YIELDED_CODE =
  'ASSISTANT_CRON_BACKGROUND_MAINTENANCE_YIELDED'
const ASSISTANT_CRON_BACKGROUND_MAINTENANCE_YIELD_RETRY_MS = 30_000

export function computeAssistantCronBackgroundMaintenanceYieldRetryAt(
  nowIso: string,
): string {
  return computeAssistantAutomationRetryAt(
    ASSISTANT_CRON_BACKGROUND_MAINTENANCE_YIELD_RETRY_MS,
    Date.parse(nowIso),
  )
}

export async function claimResolvedAssistantCronJob(input: {
  job: ResolvedAssistantCronJob
  occurrenceFallbackAt?: string | null
  paths: AssistantStatePaths
}): Promise<ResolvedAssistantCronJob> {
  if (input.job.kind === 'local') {
    const store = await readAssistantCronStore(input.paths)
    const index = resolveAssistantCronJobIndex(store, input.job.job.jobId)
    const existing = store.jobs[index] as AssistantCronJob

    if (existing.state.runningAt !== null) {
      throw new VaultCliError(
        'ASSISTANT_CRON_JOB_RUNNING',
        `Assistant cron job "${existing.name}" is already running.`,
      )
    }

    if (existing.state.pendingDeliveryIntentId) {
      throw new VaultCliError(
        'ASSISTANT_CRON_DELIVERY_PENDING',
        `Assistant cron job "${existing.name}" is waiting for outbound delivery confirmation.`,
      )
    }

    const now = new Date().toISOString()
    const claimed = assistantCronJobSchema.parse({
      ...existing,
      updatedAt: now,
      state: {
        ...existing.state,
        runningAt: now,
        runningPid: process.pid,
      },
    })

    store.jobs[index] = claimed
    await writeAssistantCronStore(input.paths, store)
    return {
      kind: 'local',
      job: claimed,
    }
  }

  const runtimeStore = await readAssistantCronCanonicalRuntimeStore(input.paths)
  const currentRuntimeState =
    findAssistantCronCanonicalRuntimeRecord(
      runtimeStore,
      resolveCanonicalAssistantCronJobId(input.job.source),
    ) ?? input.job.runtimeState

  if (currentRuntimeState.state.runningAt !== null) {
    throw new VaultCliError(
      'ASSISTANT_CRON_JOB_RUNNING',
      `Assistant cron job "${input.job.job.name}" is already running.`,
    )
  }

  if (currentRuntimeState.state.pendingDeliveryIntentId) {
    throw new VaultCliError(
      'ASSISTANT_CRON_DELIVERY_PENDING',
      `Assistant cron job "${input.job.job.name}" is waiting for outbound delivery confirmation.`,
    )
  }

  const now = new Date().toISOString()
  const runningClaimId = cryptoRandomCronClaimId()
  const occurrenceAt =
    resolveCanonicalAssistantCronOccurrenceAt(
      input.job.source,
      currentRuntimeState,
      new Date(now),
    ) ??
    input.occurrenceFallbackAt ??
    now
  const updatedRuntimeState: AssistantCronCanonicalRuntimeRecord = {
    ...currentRuntimeState,
    updatedAt: now,
    state: {
      ...currentRuntimeState.state,
      pendingOccurrenceAt: occurrenceAt,
      retryAfterAt: null,
      runningAt: now,
      runningClaimId,
      runningPid: process.pid,
    },
  }
  upsertAssistantCronCanonicalRuntimeRecord(runtimeStore, updatedRuntimeState)
  await writeAssistantCronCanonicalRuntimeStore(input.paths, runtimeStore)

  return {
    kind: 'canonical',
    source: input.job.source,
    runtimeState: updatedRuntimeState,
    job: projectCanonicalAssistantCronJob({
      source: input.job.source,
      runtimeState: updatedRuntimeState,
    }),
  }
}

export async function claimNextDueAssistantCronJob(
  paths: AssistantStatePaths,
  vault: string,
  runtimeScopeInput: AssistantCronRunnableProjectionInput = {},
): Promise<ResolvedAssistantCronJob | null> {
  return withAssistantCronWriteLock(paths, async () => {
    const [store, canonicalRecords, runtimeStore] = await Promise.all([
      readAssistantCronStore(paths),
      listCanonicalAssistantCronRecords(vault, ['active']),
      readAssistantCronCanonicalRuntimeStore(paths),
    ])
    const now = new Date().toISOString()
    const candidate = resolveNextDueAssistantCronCandidate({
      canonicalRecords,
      localStore: store,
      nowIso: now,
      runtimeScopeInput,
      runtimeStore,
    })
    if (!candidate) {
      return null
    }

    if (candidate.localJob) {
      return claimResolvedAssistantCronJob({
        paths,
        job: {
          kind: 'local',
          job: candidate.localJob,
        },
      })
    }

    const canonicalEntry = candidate.canonicalEntry
    if (!canonicalEntry) {
      throw new VaultCliError(
        'ASSISTANT_CRON_JOB_NOT_FOUND',
        `Assistant cron job "${candidate.job.name}" was not found.`,
      )
    }

    return claimResolvedAssistantCronJob({
      paths,
      job: {
        kind: 'canonical',
        source: canonicalEntry.source,
        runtimeState: canonicalEntry.runtimeState,
        job: canonicalEntry.job,
      },
      occurrenceFallbackAt: candidate.job.state.nextRunAt,
    })
  })
}

export function assertAssistantCronJobRunnableInRuntime(input: {
  job: ResolvedAssistantCronJob
} & AssistantCronRuntimeScopeInput): void {
  if (
    input.job.kind !== 'canonical' ||
    canonicalAssistantCronSourceCanRunInRuntime({
      hostedRuntimeProcess: resolveAssistantCronRuntimeScope(input),
      source: input.job.source,
    })
  ) {
    return
  }

  throw new VaultCliError(
    'ASSISTANT_CRON_RUNTIME_SCOPE_UNAVAILABLE',
    `Assistant cron job "${input.job.job.name}" is not available in this runtime.`,
  )
}

export function buildRunnableAssistantCronJobProjection(input: {
  canonicalRecords: readonly CanonicalAssistantCronJobRecord[]
  localStore: AssistantCronStore
  now?: Date
  runtimeScopeInput?: AssistantCronRunnableProjectionInput
  runtimeStore: AssistantCronCanonicalRuntimeStore
}): RunnableAssistantCronJobProjection {
  const runtimeScopeInput = input.runtimeScopeInput ?? {}
  const hostedRuntimeProcess = resolveAssistantCronRuntimeScope(runtimeScopeInput)
  const visibleLocalStore = buildVisibleLocalAssistantCronStore(input.localStore)
  const canonicalEntries: RunnableAssistantCronCanonicalEntry[] = []
  const yieldDeferredBackgroundMaintenanceEntries: RunnableAssistantCronCanonicalEntry[] = []

  for (const source of input.canonicalRecords) {
    if (
      !canonicalAssistantCronSourceCanRunInRuntime({
        hostedRuntimeProcess,
        source,
      })
    ) {
      continue
    }

    const runtimeState = resolveCanonicalRuntimeState(source, input.runtimeStore)
    const entry = {
      source,
      runtimeState,
      runtimeStatePresent: input.runtimeStore.jobs.some(
        (record) => record.jobId === resolveCanonicalAssistantCronJobId(source),
      ),
      job: projectCanonicalAssistantCronJob({
        now: input.now,
        source,
        runtimeState,
      }),
    }
    // Active foreground yield hides background maintenance from the runnable
    // set, but the entries stay visible here so status/wake computation can
    // schedule the catch-up instead of silently disarming a due occurrence.
    if (
      canonicalAssistantCronSourceIsBackgroundMaintenance(source) &&
      runtimeScopeInput.shouldYieldBackgroundMaintenance?.() === true
    ) {
      yieldDeferredBackgroundMaintenanceEntries.push(entry)
      continue
    }
    canonicalEntries.push(entry)
  }

  return {
    canonicalEntries,
    visibleLocalStore,
    yieldDeferredBackgroundMaintenanceEntries,
    jobs: sortAssistantCronJobs([
      ...visibleLocalStore.jobs,
      ...canonicalEntries.map((entry) => entry.job),
    ]),
  }
}

export function isAssistantCronBackgroundMaintenanceYieldError(
  error: unknown,
): error is VaultCliError {
  return error instanceof VaultCliError &&
    error.code === ASSISTANT_CRON_BACKGROUND_MAINTENANCE_YIELDED_CODE
}

interface ExecuteClaimedAssistantCronJobInput {
  deliveryDispatchMode?: AssistantOutboxDispatchMode
  executionContext?: AssistantExecutionContext | null
  job: ResolvedAssistantCronJob
  onEvent?: (event: AssistantRunEvent) => void
  onTraceEvent?: (event: AssistantProviderTraceEvent) => void
  paths: AssistantStatePaths
  shouldYield?: (() => boolean) | null
  signal?: AbortSignal
  shouldYieldBackgroundMaintenance?: (() => boolean) | null
  turnEnvironment?: AssistantTurnEnvironment | null
  trigger: AssistantCronTrigger
  vault: string
}

interface AssistantCronRunExecutionResult {
  automationSlug: string | null
  job: AssistantCronJob
  removedAfterRun: boolean
  run: AssistantCronRunRecord
  runErrorCode: string | null
  runFailureContext?: {
    codexErrorInfoPresent?: boolean
    codexErrorInfo?: string
    codexErrorHttpStatusCode?: number
    maintenanceReplayBarrier?: 'provider_admitted' | 'non_replayable_provider_work'
  }
}

type DeviceActivityParentAuthority = Awaited<
  ReturnType<typeof resolveDeviceActivityParentAuthority>
>

interface AssistantCronOnboardingFollowupDiagnostic {
  activeUntil: string | null
  authorityGate:
    | 'initial'
    | 'pre_provider'
    | 'pre_tool'
    | 'pre_delivery'
    | 'pre_commit'
  occurrenceAt: string
  onboardingStateCreatedAt: string | null
  onboardingStateReadError: 'invalid-json' | 'invalid-schema' | 'read-failed' | 'unknown' | null
  onboardingStateSource: 'default_missing' | 'persisted' | 'read_error'
  onboardingStateStatus: 'completed' | 'open' | 'unreadable'
  onboardingStateUpdatedAt: string | null
  scheduleKind: AssistantCronJob['schedule']['kind']
}

export async function executeClaimedAssistantCronJob(
  rawInput: ExecuteClaimedAssistantCronJobInput,
): Promise<AssistantCronRunExecutionResult> {
  const deviceActivityAuthority = await resolveDeviceActivityParentAuthority({
    job: rawInput.job,
    vault: rawInput.vault,
  })
  const deviceActivityPreparedJob = deviceActivityAuthority.route === null
    ? rawInput.job
    : {
        ...rawInput.job,
        job: assistantCronJobSchema.parse({
          ...rawInput.job.job,
          target: {
            ...rawInput.job.job.target,
            ...deviceActivityAuthority.route,
          },
        }),
      }
  let managedOwnerAuthorityTarget = deviceActivityPreparedJob.job.target
  // Maintenance has no audience. Neutralize only this ephemeral claim after
  // authority preparation; the canonical automation route remains unchanged.
  const preparedJob = assistantCronJobIsPreemptibleBackgroundMaintenance(
    deviceActivityPreparedJob,
  )
    ? {
        ...deviceActivityPreparedJob,
        job: assistantCronJobSchema.parse({
          ...deviceActivityPreparedJob.job,
          target: buildAssistantCronTarget({}),
        }),
      }
    : deviceActivityPreparedJob
  const input = {
    ...rawInput,
    job: preparedJob,
  }
  let claimedJob = input.job.job
  let managedRouteArchived = false
  let managedRouteManualOverride = false
  let managedRouteRebound = false
  const startedAt = new Date().toISOString()
  let finishedAt = startedAt
  let sessionId: string | null = null
  let response: string | null = null
  let errorText: string | null = null
  let errorCode: string | null = null
  let failureDiagnostics: Pick<
    AssistantCronRunExecutionResult,
    'runFailureContext'
  > = {}
  let failureConsumesOccurrence = false
  let foregroundYielded = false
  let outcome: AssistantCronRunOutcome = 'failed'
  let reason = 'unhandled'
  let pendingDeliveryIntentId: string | null = null
  let notificationDecision: AssistantCronRunRecord['notificationDecision'] = null
  let groupEmailRecoveryAuthorized = false
  let canonicalSourceDisposition: AssistantCronCanonicalSourceDisposition = 'current'
  let canonicalSourceSkipReason: string | null = null
  let managedOwnerAuthorization: AssistantCronManagedOwnerAuthorization = {
    kind: 'unmanaged',
  }
  let managedOwnerSkipReason: string | null = null
  let preparedJournal: PreparedJournalContext | null = null
  let notificationDecisionKind: string | null = null
  let notificationDeliveryOutcomeKind: string | null = null
  let onboardingFollowupDiagnostic:
    | AssistantCronOnboardingFollowupDiagnostic
    | null = null
  // Preemptible background maintenance has exactly one yield owner: the
  // maintenance cancellation below. Wiring the generic foreground poller too
  // (hosted passes the same predicate as both callbacks) created a race
  // where whichever poll aborted first decided between a clean maintenance
  // release and a spurious failed foreground-yield run.
  const maintenanceJob = assistantCronJobIsPreemptibleBackgroundMaintenance(input.job)
  let maintenanceProviderStarted = false
  let notificationProviderStarted = false
  const foregroundPreemption = createAssistantCronForegroundPreemption({
    jobName: claimedJob.name,
    parentSignal: input.signal,
    shouldYield: maintenanceJob ? null : input.shouldYield ?? null,
  })
  const occurrenceAt =
    input.job.kind === 'canonical'
      ? input.job.runtimeState.state.pendingOccurrenceAt ??
        resolveCanonicalAssistantCronOccurrenceAt(
          input.job.source,
          input.job.runtimeState,
        ) ??
        startedAt
      : claimedJob.state.nextRunAt ?? startedAt
  const scheduledGroupEmailAuthority =
    resolveAssistantCronScheduledGroupEmailAuthority({
      job: input.job,
      occurrenceAt,
      trigger: input.trigger,
    })
  const yieldCancellation = createAssistantCronBackgroundMaintenanceCancellation({
    job: input.job,
    signal: foregroundPreemption.signal ?? null,
    shouldYieldBackgroundMaintenance:
      input.shouldYieldBackgroundMaintenance ?? null,
  })
  try {
    const clinicalRoute = await assertClinicalCronTransport(claimedJob, input.executionContext, yieldCancellation.signal)
    if (yieldCancellation.signal.aborted) {
      if (yieldCancellation.yieldRequested()) {
        throw createAssistantCronBackgroundMaintenanceYieldError()
      }

      if (foregroundPreemption.wasForegroundYielded()) {
        throw buildAssistantCronForegroundYieldedError(claimedJob.name)
      }

      throw new VaultCliError(
        'ASSISTANT_CRON_ABORTED',
        `Assistant cron job "${claimedJob.name}" was aborted before it started.`,
      )
    }

    if (yieldCancellation.shouldYield()) {
      throw createAssistantCronBackgroundMaintenanceYieldError()
    }

    if (input.job.kind === 'canonical') {
      await assertCanonicalRuntimeClaimCurrent({
        job: input.job,
        paths: input.paths,
      })
      const authority = await resolveAssistantCronCanonicalSourceAuthority({
        job: input.job,
        now: new Date(startedAt),
        trigger: input.trigger,
        vault: input.vault,
      })
      if (authority.kind !== 'current') {
        canonicalSourceDisposition = authority.kind
        canonicalSourceSkipReason = authority.reason
      }
      if (
        canonicalSourceSkipReason === null
        && scheduledGroupEmailAuthority
      ) {
        groupEmailRecoveryAuthorized = true
        pendingDeliveryIntentId = (
          await findAssistantGroupEmailParentIntent({
            authority: scheduledGroupEmailAuthority,
            vault: input.vault,
          })
        )?.intentId ?? null
      }
    }

    const staleError = resolveStaleAssistantCronNotificationError({
      job: input.job,
      trigger: input.trigger,
      nowIso: startedAt,
      occurrenceAt,
    })

    if (
      deviceActivityAuthority.error === null &&
      canonicalSourceSkipReason === null &&
      pendingDeliveryIntentId === null
    ) {
      managedOwnerAuthorization =
        await resolveAssistantCronManagedOwnerAuthorization({
          allowRouteRecovery: true,
          executionContext: input.executionContext ?? null,
          job: input.job,
          occurrenceExpired: staleError !== null,
          signal: yieldCancellation.signal,
          target: managedOwnerAuthorityTarget,
          vault: input.vault,
        })
      const routeUpdate = resolveManagedOwnerRouteUpdate({
        authorization: managedOwnerAuthorization,
        job: input.job,
        target: managedOwnerAuthorityTarget,
      })
      input.job = routeUpdate.job
      claimedJob = routeUpdate.job.job
      managedOwnerAuthorityTarget = routeUpdate.target
      managedRouteArchived = routeUpdate.archived
      managedRouteManualOverride = routeUpdate.manualOverride
      managedRouteRebound = routeUpdate.rebound
      managedOwnerSkipReason = resolveManagedOwnerSkipReason(managedOwnerAuthorization)
    }

    // Lifecycle-owned writes happen before notification expiry so a cleanup
    // failure remains retryable even when its next attempt crosses the stale
    // delivery window. Expiry may suppress the outbound, never the owner work.
    let lifecycleSkipReason: string | null = null
    if (
      deviceActivityAuthority.error === null &&
      canonicalSourceSkipReason === null &&
      managedOwnerSkipReason === null &&
      managedOwnerAuthorization.kind !== 'expired_refusal' &&
      pendingDeliveryIntentId === null &&
      input.job.kind === 'canonical' &&
      input.job.source.kind === 'automation'
    ) {
      const onboardingFollowup =
        await readAssistantCronOnboardingFollowupDiagnostic({
          authorityGate: 'initial',
          job: input.job,
          occurrenceAt,
          vault: input.vault,
        })
      if (onboardingFollowup) {
        onboardingFollowupDiagnostic = onboardingFollowup.diagnostic
        if (isAssistantCronOnboardingFollowupPredecessorJob(input.job)) {
          throw buildAssistantCronOnboardingFollowupReconciliationRequiredError()
        } else if (onboardingFollowup.error) {
          throw onboardingFollowup.error
        } else if (
          onboardingFollowup.diagnostic.onboardingStateStatus === 'completed'
        ) {
          lifecycleSkipReason =
            ASSISTANT_CRON_ONBOARDING_FOLLOWUP_COMPLETED_ERROR
        }
      }
      if (staleError === null) {
        preparedJournal = await prepareCronJournal({
          automationId: input.job.source.automationId, skipReason: lifecycleSkipReason,
          executionContext: input.executionContext, channel: claimedJob.target.channel,
          vault: input.vault, occurrenceAt, signal: yieldCancellation.signal,
        })
      }
      lifecycleSkipReason = await runAssistantCronAutomationPreconditions({
        paths: input.paths,
        preparedJournal,
        notificationExpired: staleError !== null,
        trigger: input.trigger,
        source: input.job.source,
        occurrenceAt,
        vault: input.vault,
        executionContext: input.executionContext ?? null,
        signal: yieldCancellation.signal,
        skipReason: lifecycleSkipReason,
      })
    }

    if (canonicalSourceSkipReason !== null) {
      outcome = 'skipped_gate'
      reason = `canonical_source_${canonicalSourceDisposition}`
      errorText = canonicalSourceSkipReason
    } else if (deviceActivityAuthority.error !== null) {
      outcome = 'skipped_gate'
      reason = 'device_activity_authority_stale'
      errorText = deviceActivityAuthority.error
    } else if (pendingDeliveryIntentId !== null) {
      outcome = 'delivery_pending'
      reason = 'delivery_pending'
    } else if (managedOwnerSkipReason !== null) {
      outcome = 'skipped_gate'
      reason = managedOwnerSkipReason ===
          ASSISTANT_CRON_MANAGED_AUTOMATION_RETIRED_ERROR
        ? 'managed_automation_retired'
        : 'managed_owner_scope_mismatch'
      errorText = managedOwnerSkipReason
    } else if (staleError) {
      outcome = 'expired'
      reason = 'late_occurrence'
      errorText = staleError.message
      emitAssistantCronOccurrenceExpiredEvent({
        job: input.job,
        latenessMinutes: staleError.latenessMinutes,
        onEvent: input.onEvent,
        occurrenceAt,
      })
    } else {
      const onboardingSkipError =
        await resolveResearchOrientedManagedAutomationOnboardingSkipError({
          job: input.job,
          vault: input.vault,
        })

      if (onboardingSkipError !== null) {
        outcome = 'skipped_gate'
        reason = onboardingSkipError === ASSISTANT_CRON_ONBOARDING_OPEN_RESEARCH_SKIP_ERROR
          ? 'onboarding_open'
          : 'onboarding_unreadable'
        errorText = onboardingSkipError
      } else if (
        input.job.kind === 'canonical' &&
        input.job.source.kind === 'scheduledLog'
      ) {
        assertAssistantCronForegroundNotYielded({
          jobName: claimedJob.name,
          shouldYield: input.shouldYield ?? null,
        })
        response = await runScheduledLogCronJob({
          vault: input.vault,
          scheduledLogId: input.job.source.scheduledLogId,
          occurrenceAt,
          beforeWrite: async () => {
            assertAssistantCronForegroundNotYielded({
              jobName: claimedJob.name,
              shouldYield: input.shouldYield ?? null,
            })
          },
        })
        assertAssistantCronForegroundNotYielded({
          jobName: claimedJob.name,
          shouldYield: input.shouldYield ?? null,
        })
        outcome = 'no_op'
        reason = 'scheduled_log'
      } else {
        // Background maintenance never delivers (exact-skip policy), so a
        // stale or unresolvable route must not block the memory work.
        if (!assistantCronJobIsPreemptibleBackgroundMaintenance(input.job)) {
          validateAssistantCronDeliveryTarget(
            claimedJob.target,
            assistantCronExecutionDeliveryTargetProfile(input),
          )
        }
        const serviceTier = resolveAssistantCronTurnServiceTier({
          executionContext: input.executionContext ?? null,
          job: input.job,
          consecutiveFailures: claimedJob.state.consecutiveFailures,
          occurrenceAt,
        })
        const scheduledInvocationAuthority =
          resolveAssistantCronScheduledInvocationAuthority({
            job: input.job,
            occurrenceAt,
            trigger: input.trigger,
          })
        const automationTurn = buildAssistantAutomationTurnEnvelope({
          assistantTargetOverride:
            resolveAssistantCronAutomationTargetOverride(input.job) ??
            deviceActivityAuthority.assistantTargetOverride,
          deliveryDispatchMode: input.deliveryDispatchMode,
          executionContext: input.executionContext,
          scheduledAutomationAuthority: scheduledGroupEmailAuthority,
          scheduledInvocationAuthority,
          scheduledOccurrenceAt: occurrenceAt,
          serviceTier,
          signal: yieldCancellation.signal,
          turnEnvironment: input.turnEnvironment ?? null,
          turnTrigger: 'automation-cron',
        })
        const review = await prepareClinicalReview(input.vault, claimedJob, lifecycleSkipReason)
        lifecycleSkipReason = review.skipReason
        if (lifecycleSkipReason !== null) {
          outcome = 'skipped_gate'
          reason = 'lifecycle_precondition'
          errorText = lifecycleSkipReason
        } else {
          if (yieldCancellation.shouldYield()) {
            throw createAssistantCronBackgroundMaintenanceYieldError()
          }

          if (!maintenanceJob) {
            assertAssistantCronForegroundNotYielded({
              jobName: claimedJob.name,
              shouldYield: input.shouldYield ?? null,
            })
          }
          const authorizedDelivery = await resolveClaimedNotificationRoute({
            clinicalRoute, maintenanceJob, managedOwnerAuthorization, target: claimedJob.target,
            executionContext: input.executionContext, signal: yieldCancellation.signal,
          })
          const deliveryRoute = authorizedDelivery.route
          const postureExecutionContext =
            appendAssistantHostedDynamicContextPrompt({
              executionContext:
                automationTurn.executionContext ?? { hosted: null },
              prompt: buildAssistantLinqDeliveryPosturePrompt(
                authorizedDelivery.deliveryPosture,
              ),
            })
          const groupScopedExecutionContext =
            scopeAssistantCronScheduledGroupTools({
              channel: claimedJob.target.channel,
              executionContext: postureExecutionContext,
              route: deliveryRoute,
              routeAuthorityVerified: !maintenanceJob,
              scheduledInvocationAuthority,
            })
          const scopedNotificationExecutionContext = scopeAssistantCronAutomationTool({
            executionContext: groupScopedExecutionContext,
            target: claimedJob.target,
            authorizedDelivery,
            routeAuthorityVerified: !maintenanceJob,
          })
          const notificationExecutionContext = withPreparedJournal(scopedNotificationExecutionContext, preparedJournal)
          const assertNotificationStillAuthorized = async (
            authorityGate: AssistantCronOnboardingFollowupDiagnostic['authorityGate'],
          ): Promise<void> => {
            await assertClinicalCronTransport(claimedJob, input.executionContext, yieldCancellation.signal)
            const authority = await resolveAssistantCronCanonicalSourceAuthority({
              job: input.job,
              now: new Date(),
              trigger: input.trigger,
              vault: input.vault,
            })
            if (authority.kind !== 'current') {
              canonicalSourceDisposition = authority.kind
              throw new AssistantCronCanonicalSourceInvalidatedError(authority)
            }
            if (deviceActivityAuthority.automationId !== null) {
              const currentDeviceActivityAuthority =
                await resolveDeviceActivityParentAuthority({
                  job: rawInput.job,
                  vault: input.vault,
                })
              if (
                currentDeviceActivityAuthority.error !== null ||
                currentDeviceActivityAuthority.automationId !==
                  deviceActivityAuthority.automationId
              ) {
                throw new AssistantCronDeviceActivityParentInvalidatedError()
              }
            }
            await assertAssistantCronLifecycleNotificationStillAuthorized({
              authorityGate,
              job: input.job,
              onOnboardingFollowupDiagnostic(diagnostic) {
                onboardingFollowupDiagnostic = diagnostic
              },
              occurrenceAt,
              vault: input.vault,
            })
            await assertAssistantCronManagedOwnerStillAuthorized({
              expected: managedOwnerAuthorization,
              executionContext: input.executionContext ?? null,
              job: input.job,
              signal: yieldCancellation.signal,
              target: managedOwnerAuthorityTarget,
            })

            if (notificationExecutionContext?.hosted?.groupTool) {
              const currentAuthorizedDelivery =
                await resolveAssistantCronAuthorizedNotificationDeliveryRoute({
                  executionContext: input.executionContext ?? null,
                  signal: yieldCancellation.signal,
                  target: claimedJob.target,
                })
              const currentRoute = currentAuthorizedDelivery.route
              const expectedTarget = normalizeNullableString(
                deliveryRoute.bindingDelivery?.target
                  ?? deliveryRoute.deliveryTarget,
              )
              const currentTarget = normalizeNullableString(
                currentRoute.bindingDelivery?.target
                  ?? currentRoute.deliveryTarget,
              )
              if (
                currentRoute.threadIsDirect !== false
                || !expectedTarget
                || currentTarget !== expectedTarget
              ) {
                throw new VaultCliError(
                  'ASSISTANT_CRON_GROUP_ROUTE_STALE',
                  'Scheduled group route changed before the next tool or delivery.',
                  { retryable: true },
                )
              }
            }
          }
          const recordNotificationDecision = (
            decision: AssistantNotificationResult['decision'] | null | undefined,
          ): void => {
            if (!decision || !notificationProviderStarted) {
              return
            }
            notificationDecision = decision.kind === 'skip'
              ? { kind: 'skip', reasonCode: 'provider_skip' }
              : { kind: 'send_message', reasonCode: 'provider_send_message' }
          }
          const notificationInput: Parameters<
            typeof sendAssistantNotificationLocal
          >[0] = {
            vault: input.vault,
            ...automationTurn,
            executionContext: notificationExecutionContext,
            // Provider admission distinguishes provider decisions from host
            // gates. For maintenance it is also the replay barrier: admitted
            // work may have committed writes before a terminal interruption.
            onProviderRequestStarted: () => {
              notificationProviderStarted = true
              if (maintenanceJob) {
                maintenanceProviderStarted = true
              }
            },
            beforeProviderAcceptedInputs: () =>
              assertNotificationStillAuthorized('pre_provider'),
            beforeDelivery: async (context) => {
              recordNotificationDecision(context?.decision)
              await assertNotificationStillAuthorized('pre_delivery')
            },
            beforeToolExecution: () =>
              assertNotificationStillAuthorized('pre_tool'),
            beforeCommit: async (context) => {
              recordNotificationDecision(context.decision)
              await assertNotificationStillAuthorized('pre_commit')
              await preemptAssistantCronNotificationCommitForForeground({
                allowTerminalNoDelivery:
                  assistantCronDeviceActivitySkipConsumesOccurrence({
                    decision: context.decision,
                    deliveryOutcome: context.deliveryOutcome ?? null,
                    job: input.job,
                  }),
                deliveryOutcome: context.deliveryOutcome ?? null,
                foregroundPreemption,
                jobName: claimedJob.name,
                shouldYield: input.shouldYield ?? null,
                vault: input.vault,
              })
            },
            instructions: buildAssistantCronExecutionInstructions(
              input.job,
              deviceActivityAuthority,
              occurrenceAt,
              preparedJournal,
              review.prompt,
            ),
            scheduledAutomationScheduleKind:
              input.job.kind === 'canonical'
                && input.job.source.kind === 'automation'
                ? input.job.source.schedule.kind
                : null,
            ...buildAssistantCronNotificationDeliveryInput({
              authorizedDelivery,
              deliveryDispatchMode: input.deliveryDispatchMode,
              deviceActivityAuthority,
              job: input.job,
              occurrenceAt,
              trigger: input.trigger,
            }),
            onTraceEvent: input.onTraceEvent,
            onGroupEmailPendingDeliveryIntentId: (intentId) => {
              pendingDeliveryIntentId = intentId
            },
            operatorAuthority: 'direct-operator',
            workingDirectory: input.vault,
          }
          const result = await sendAssistantNotificationLocal(notificationInput)

          recordNotificationDecision(result.decision)
          sessionId = result.session.sessionId
          response = result.response ?? result.decision.privateSummary
          notificationDecisionKind = result.decision?.kind ?? null
          notificationDeliveryOutcomeKind =
            result.deliveryOutcome?.kind ?? 'none'
          const foregroundYieldedAfterNotification =
            !maintenanceJob &&
            (foregroundPreemption.wasForegroundYielded() ||
              input.shouldYield?.() === true)
          const notificationOutcome = resolveAssistantCronNotificationOutcome({
            foregroundYielded: foregroundYieldedAfterNotification,
            job: input.job,
            result,
          })
          // A result can omit a parent already accepted through the callback.
          // Keep that partial delivery evidence when classification adds no id.
          if (notificationOutcome.pendingDeliveryIntentId !== undefined) {
            pendingDeliveryIntentId = notificationOutcome.pendingDeliveryIntentId
          }
          outcome = notificationOutcome.outcome
          reason = notificationOutcome.reason
        }
      }
    }
  } catch (error) {
    if (
      pendingDeliveryIntentId === null
      && groupEmailRecoveryAuthorized
      && scheduledGroupEmailAuthority
    ) {
      try {
        pendingDeliveryIntentId = (
          await findAssistantGroupEmailParentIntent({
            authority: scheduledGroupEmailAuthority,
            vault: input.vault,
          })
        )?.intentId ?? null
      } catch {
        // Preserve the original failure. A failed recovery read leaves the
        // occurrence retryable, and the next run checks durable outbox state
        // before admitting the provider.
      }
    }
    const backgroundMaintenanceYielded =
      isAssistantCronBackgroundMaintenanceYieldError(error) ||
      yieldCancellation.yieldRequested()
    // Provider admission is the single replay barrier for maintenance: any
    // terminal failure after admission may have committed memory writes even
    // when the completed-command event was lost, so the occurrence is
    // consumed. The overlapping evidence window makes a skipped night safe;
    // a replay after a committed write is not. The raw-event detector stays
    // only as a defensive signal for pre-admission edge cases.
    const nonReplayableBackgroundMaintenanceWork =
      maintenanceJob &&
      (maintenanceProviderStarted ||
        assistantNotificationErrorHasNonReplayableProviderWork(error))
    if (nonReplayableBackgroundMaintenanceWork) {
      // Capture only the shared finite diagnostics before replacing the text.
      failureDiagnostics = describeAssistantCronFailure(
        error,
        maintenanceProviderStarted,
      )
      errorText = ASSISTANT_CRON_BACKGROUND_MAINTENANCE_NON_REPLAYABLE_WORK_ERROR
      errorCode = backgroundMaintenanceYielded
        ? ASSISTANT_CRON_BACKGROUND_MAINTENANCE_YIELDED_CODE
        : error instanceof VaultCliError ? error.code : null
      outcome = 'no_op'
      reason = 'background_maintenance_non_replayable_work'
    } else if (backgroundMaintenanceYielded) {
      if (yieldCancellation.yieldRequested()) {
        await releaseClaimedAssistantCronJobAfterBackgroundMaintenanceYield({
          job: input.job,
          paths: input.paths,
        })
        throw createAssistantCronBackgroundMaintenanceYieldError()
      } else {
        errorText = errorMessage(error)
        errorCode = error instanceof VaultCliError ? error.code : null
        outcome = 'failed'
        reason = errorCode ?? 'background_maintenance_yield_failed'
      }
    } else if (error instanceof AssistantCronCanonicalSourceInvalidatedError) {
      canonicalSourceDisposition = error.disposition
      errorText = error.message
      errorCode = error.code
      outcome = 'skipped_gate'
      reason = `canonical_source_${error.disposition}`
    } else if (error instanceof AssistantCronGateSkipError) {
      errorText = error.message
      errorCode = error.code
      outcome = 'skipped_gate'
      reason = error.skipReason
    } else {
      const yieldedError =
        error instanceof AssistantCronForegroundYieldedError ||
        (
          foregroundPreemption.wasForegroundYielded() &&
          !input.signal?.aborted
        )
      if (yieldedError) {
        foregroundYielded = true
        errorText = ASSISTANT_CRON_FOREGROUND_YIELDED_ERROR
        errorCode = 'ASSISTANT_CRON_FOREGROUND_YIELDED'
        reason = 'foreground_yielded'
      } else {
        errorText = errorMessage(error)
        errorCode = readAssistantCronErrorCode(error)
        failureDiagnostics = describeAssistantCronFailure(error)
        failureConsumesOccurrence = assistantCronDeliveryFailureConsumesOccurrence(
          error,
          input.job,
        )
        reason = errorCode ?? 'error'
      }
      outcome = 'failed'
    }
  } finally {
    foregroundPreemption.dispose()
    finishedAt = new Date().toISOString()
    yieldCancellation.dispose()
  }

  if (pendingDeliveryIntentId) {
    foregroundYielded = false
    outcome = 'delivery_pending'
    reason = errorCode
      ? `delivery_pending_after_${errorCode}`
      : errorText
        ? 'delivery_pending_after_error'
        : 'delivery_pending'
  }

  const run = assistantCronRunRecordSchema.parse({
    schema: ASSISTANT_CRON_RUN_SCHEMA,
    runId: cryptoRandomRunId(),
    jobId: claimedJob.jobId,
    trigger: input.trigger,
    outcome,
    reason: normalizeAssistantCronRunReason(reason),
    startedAt,
    finishedAt,
    sessionId,
    response: truncateAssistantCronResponse(response),
    responseLength: response?.length ?? 0,
    error: errorText,
    notificationDecision,
    scheduledOccurrenceAt: occurrenceAt,
  })

  const finalized = await withAssistantCronWriteLock(input.paths, async () => {
    if (input.job.kind === 'local') {
      await appendAssistantCronRun(input.paths, run)

      const store = await readAssistantCronStore(input.paths)
      const index = store.jobs.findIndex((job) => job.jobId === claimedJob.jobId)

      if (index === -1) {
        return {
          job: claimedJob,
          removedAfterRun: true,
        }
      }

      const current = store.jobs[index] as AssistantCronJob
      const finalizedJob = finalizeAssistantCronJobAfterRun({
        job: current,
        finishedAt,
        foregroundYielded,
        failureConsumesOccurrence,
        responseSessionId: sessionId,
        pendingDeliveryIntentId,
        run,
      })
      let removedAfterRun = false

      if (
        shouldRemoveAssistantCronJobAfterRun(
          current,
          run,
          pendingDeliveryIntentId,
          failureConsumesOccurrence,
        )
      ) {
        store.jobs.splice(index, 1)
        removedAfterRun = true
      } else {
        store.jobs[index] = finalizedJob
      }

      await writeAssistantCronStore(input.paths, store)
      return {
        job: finalizedJob,
        removedAfterRun,
      }
    }

    const runtimeStore = await readAssistantCronCanonicalRuntimeStore(input.paths, {
      reclaimStaleRunningClaims: false,
    })
    const currentRuntimeState =
      findAssistantCronCanonicalRuntimeRecord(
        runtimeStore,
        resolveCanonicalAssistantCronJobId(input.job.source),
      ) ?? input.job.runtimeState
    if (!canonicalRuntimeClaimMatches(input.job.runtimeState, currentRuntimeState)) {
      return {
        job: projectCanonicalAssistantCronJob({
          source: input.job.source,
          runtimeState: currentRuntimeState,
        }),
        removedAfterRun: false,
      }
    }
    await appendAssistantCronRun(input.paths, run)

    const usesSessionPin = automationContinuityUsesSessionPin(input.job.source)
    const updatedRuntimeState = finalizeCanonicalAssistantCronRuntimeAfterRun({
      finishedAt,
      foregroundYielded,
      failureConsumesOccurrence,
      run,
      runtimeState: currentRuntimeState,
      responseSessionId: usesSessionPin ? sessionId : null,
      pendingDeliveryIntentId,
      source: input.job.source,
    })
    const persistedRuntimeState = buildPersistedCanonicalCronRuntimeState({
      currentRuntimeState,
      finishedAt,
      managedRouteManualOverride,
      managedRouteRebound,
      sessionId,
      source: input.job.source,
      updatedRuntimeState,
      usesSessionPin,
    })
    const finalizedJob = projectCanonicalAssistantCronJob({
      source: input.job.source,
      runtimeState: persistedRuntimeState,
    })
    let removedAfterRun = false

    if (shouldDropCanonicalCronRuntimeRecord(canonicalSourceDisposition, managedRouteArchived)) {
      removeAssistantCronCanonicalRuntimeRecord(
        runtimeStore,
        resolveCanonicalAssistantCronJobId(input.job.source),
      )
      removedAfterRun = true
    } else if (canonicalSourceDisposition === 'changed') {
      upsertAssistantCronCanonicalRuntimeRecord(runtimeStore, persistedRuntimeState)
    } else if (
      shouldRemoveAssistantCronJobAfterRun(
        finalizedJob,
        run,
        pendingDeliveryIntentId,
        failureConsumesOccurrence,
      ) &&
      await archiveCanonicalAssistantCronSourceIfOccurrenceCurrent({
        occurrenceAt,
        source: input.job.source,
        vault: input.vault,
      })
    ) {
      removeAssistantCronCanonicalRuntimeRecord(
        runtimeStore,
        resolveCanonicalAssistantCronJobId(input.job.source),
      )
      removedAfterRun = true
    } else {
      upsertAssistantCronCanonicalRuntimeRecord(runtimeStore, persistedRuntimeState)
    }

    await writeAssistantCronCanonicalRuntimeStore(input.paths, runtimeStore)

    return {
      job:
        removedAfterRun
          ? finalizedJob
          : projectCanonicalAssistantCronJob({
              source: input.job.source,
              runtimeState: persistedRuntimeState,
            }),
      removedAfterRun,
    }
  })

  emitAssistantCronOnboardingFollowupCompletedEvent({
    diagnostic: onboardingFollowupDiagnostic,
    notificationDecisionKind,
    notificationDeliveryOutcomeKind,
    onEvent: input.onEvent,
    run,
  })

  return {
    automationSlug: resolveAssistantCronAutomationSlug(input.job),
    job: finalized.job,
    removedAfterRun: finalized.removedAfterRun,
    run,
    // Typed failure class (e.g. ASSISTANT_CODEX_USAGE_LIMIT) for runtime-log
    // observability; the persisted run record keeps only the error text.
    runErrorCode: errorCode,
    ...failureDiagnostics,
  }
}

function describeAssistantCronFailure(
  error: unknown,
  providerAdmitted?: boolean,
): Pick<AssistantCronRunExecutionResult, 'runFailureContext'> {
  const context = describeAssistantAutoReplyFailure(error).context
  return {
    runFailureContext: {
      ...(providerAdmitted === undefined ? {} : {
        maintenanceReplayBarrier: providerAdmitted
          ? 'provider_admitted'
          : 'non_replayable_provider_work',
      }),
      ...(typeof context?.codexErrorInfoPresent === 'boolean'
        ? { codexErrorInfoPresent: context.codexErrorInfoPresent }
        : {}),
      ...(typeof context?.codexErrorInfo === 'string'
        ? { codexErrorInfo: context.codexErrorInfo }
        : {}),
      ...(typeof context?.codexErrorHttpStatusCode === 'number'
        ? { codexErrorHttpStatusCode: context.codexErrorHttpStatusCode }
        : {}),
    },
  }
}

function buildAssistantCronNotificationDeliveryInput(input: Pick<
  ExecuteClaimedAssistantCronJobInput,
  'deliveryDispatchMode' | 'job' | 'trigger'
> & {
  authorizedDelivery: Awaited<
    ReturnType<typeof resolveAssistantCronAuthorizedNotificationDeliveryRoute>
  >
  deviceActivityAuthority: DeviceActivityParentAuthority
  occurrenceAt: string
}) {
  const claimedJob = input.job.job
  const deliveryRoute = input.authorizedDelivery.route
  return {
    deliveryDedupeToken: buildAssistantCronNotificationDedupeToken({
      job: claimedJob,
      trigger: input.trigger,
    }),
    deliveryIdempotencyKey: claimedJob.clinicalChange
      ? clinicalChangeDeliveryKey(claimedJob.clinicalChange.runId)
      : buildAssistantCronDeviceActivityDeliveryIdempotencyKey({
          job: claimedJob,
          trigger: input.trigger,
        }),
    hostedDeliveryIdempotency: buildAssistantCronHostedDeliveryIdempotency({
      job: claimedJob,
      trigger: input.trigger,
    }),
    sessionId: claimedJob.target.sessionId,
    alias: claimedJob.target.alias,
    allowBindingRebind: claimedJob.target.sessionId !== null,
    channel: claimedJob.target.channel,
    identityId: claimedJob.target.identityId,
    outboxAutomationAuthority:
      resolveAssistantCronOutboxAutomationAuthority(input.job),
    outboxAutomationContextReferences:
      resolveAssistantCronOutboxAutomationContextReferences(
        input.job,
        input.deviceActivityAuthority,
      ),
    outboxPlannedOccurrenceAt:
      resolveAssistantCronOutboxPlannedOccurrenceAt({
        job: input.job,
        occurrenceAt: input.occurrenceAt,
      }),
    outboxExternalThreadRouteAuthority:
      input.authorizedDelivery.externalThreadRouteAuthority,
    deviceActivityOccurrence: resolveAssistantCronDeviceActivityOccurrence({
      deviceActivityAuthority: input.deviceActivityAuthority,
      job: claimedJob,
      threadIsDirect: deliveryRoute.threadIsDirect,
      trigger: input.trigger,
    }),
    participantId: claimedJob.target.participantId,
    turnPolicy: resolveAssistantCronNotificationTurnPolicy(input.job),
    responsePolicy: resolveAssistantCronNotificationResponsePolicy(input.job),
    threadId:
      input.authorizedDelivery.conversationThreadId ??
      claimedJob.target.threadId,
    bindingDeliveryTarget:
      deliveryRoute.bindingDelivery?.target ??
      deliveryRoute.deliveryTarget ??
      undefined,
    deferCommitUntilDeliveryAccepted:
      input.deliveryDispatchMode === 'queue-only',
    deliveryKind: deliveryRoute.bindingDelivery?.kind ?? undefined,
    deliverySource: claimedJob.target.deliverySource,
    deliveryTarget: deliveryRoute.deliveryTarget,
    threadIsDirect: deliveryRoute.threadIsDirect,
  }
}

/** The live route, not the saved target, decides whether a sync run is private. */
function resolveAssistantCronDeviceActivityOccurrence(input: {
  deviceActivityAuthority: DeviceActivityParentAuthority
  job: AssistantCronJob
  threadIsDirect: boolean | null | undefined
  trigger: ExecuteClaimedAssistantCronJobInput['trigger']
}): AssistantDeviceActivityOccurrence | null {
  const parentAutomationId = input.deviceActivityAuthority.automationId
  const metadata = readAssistantDeviceActivityCronJobMetadata(input.job.name)
  return parentAutomationId !== null
    && metadata !== null
    && input.trigger === 'scheduled'
    && input.threadIsDirect === true
    ? { occurrenceKey: metadata.occurrenceKey, parentAutomationId }
    : null
}

function resolveAssistantCronNotificationOutcome(input: {
  foregroundYielded: boolean
  job: ResolvedAssistantCronJob
  result: AssistantNotificationResult
}): {
  outcome: 'delivered' | 'delivery_pending' | 'no_op'
  reason: string
  pendingDeliveryIntentId?: string
} {
  const { result } = input
  const deviceActivitySkipConsumedOccurrence =
    assistantCronDeviceActivitySkipConsumesOccurrence({
      decision: result.decision,
      deliveryOutcome: result.deliveryOutcome ?? null,
      job: input.job,
    })
  const groupEmailPendingDeliveryIntentId =
    resolveAssistantCronGroupEmailPendingDeliveryIntentId(result)
  if (assistantCronGroupEmailAttemptFailed(result)) {
    throw new VaultCliError(
      'ASSISTANT_GROUP_EMAIL_DELIVERY_FAILED',
      'Group email delivery did not complete.',
    )
  }
  if (groupEmailPendingDeliveryIntentId) {
    return {
      outcome: 'delivery_pending',
      reason: 'delivery_pending',
      pendingDeliveryIntentId: groupEmailPendingDeliveryIntentId,
    }
  }
  if (result.deliveryOutcome?.kind === 'queued') {
    return {
      outcome: 'delivery_pending',
      reason: 'delivery_pending',
      pendingDeliveryIntentId: result.deliveryOutcome.intentId,
    }
  }
  // Completed maintenance and accepted delivery are terminal even when
  // foreground input arrived during the turn. The coordinator excludes
  // maintenance from foreground yield before classifying this result.
  if (
    input.foregroundYielded &&
    result.deliveryOutcome?.kind !== 'sent' &&
    !deviceActivitySkipConsumedOccurrence
  ) {
    throw buildAssistantCronForegroundYieldedError(input.job.job.name)
  }
  return {
    outcome: result.deliveryOutcome?.kind === 'sent' ? 'delivered' : 'no_op',
    reason: result.deliveryOutcome?.kind === 'sent' ? 'sent' : 'no_delivery',
  }
}

async function resolveResearchOrientedManagedAutomationOnboardingSkipError(input: {
  job: ResolvedAssistantCronJob
  vault: string
}): Promise<string | null> {
  if (!isResearchOrientedManagedAutomationCronJob(input.job)) {
    return null
  }

  try {
    const onboardingState = await readAssistantOnboardingState(input.vault)
    return onboardingState.status === 'open'
      ? ASSISTANT_CRON_ONBOARDING_OPEN_RESEARCH_SKIP_ERROR
      : null
  } catch {
    return ASSISTANT_CRON_ONBOARDING_UNREADABLE_RESEARCH_SKIP_ERROR
  }
}

async function readAssistantCronOnboardingFollowupDiagnostic(input: {
  authorityGate: AssistantCronOnboardingFollowupDiagnostic['authorityGate']
  job: ResolvedAssistantCronJob
  occurrenceAt: string
  vault: string
}): Promise<{
  diagnostic: AssistantCronOnboardingFollowupDiagnostic
  error: unknown | null
} | null> {
  if (!isAssistantCronOnboardingFollowupJob(input.job)) {
    return null
  }
  if (input.job.source.kind !== 'automation') {
    return null
  }

  const base = {
    activeUntil: input.job.source.activeUntil,
    authorityGate: input.authorityGate,
    occurrenceAt: input.occurrenceAt,
    scheduleKind: input.job.source.schedule.kind,
  }
  try {
    const state = await readAssistantOnboardingState(input.vault)
    return {
      diagnostic: {
        ...base,
        onboardingStateCreatedAt: state.createdAt,
        onboardingStateReadError: null,
        onboardingStateSource:
          state.createdAt === null ? 'default_missing' : 'persisted',
        onboardingStateStatus: state.status,
        onboardingStateUpdatedAt: state.updatedAt,
      },
      error: null,
    }
  } catch (error) {
    const onboardingStateReadError = isAssistantOnboardingStateReadError(error)
    const authorityError = onboardingStateReadError
      ? new VaultCliError(
          'ASSISTANT_ONBOARDING_AUTHORITY_UNAVAILABLE',
          'Onboarding follow-up authority could not be revalidated.',
          {
            reason: error.reason,
            retryable: true,
          },
        )
      : error
    return {
      diagnostic: {
        ...base,
        onboardingStateCreatedAt: null,
        onboardingStateReadError: onboardingStateReadError
          ? error.reason
          : 'unknown',
        onboardingStateSource: 'read_error',
        onboardingStateStatus: 'unreadable',
        onboardingStateUpdatedAt: null,
      },
      error: authorityError,
    }
  }
}

function isAssistantCronOnboardingFollowupJob(
  job: ResolvedAssistantCronJob,
): job is Extract<ResolvedAssistantCronJob, { kind: 'canonical' }> & {
  source: CanonicalAutomationAssistantCronJobRecord
} {
  if (job.kind !== 'canonical' || job.source.kind !== 'automation') {
    return false
  }
  return isRecognizedMurphOnboardingFollowupAutomation(job.source)
}

function isAssistantCronOnboardingFollowupPredecessorJob(
  job: ResolvedAssistantCronJob,
): job is Extract<ResolvedAssistantCronJob, { kind: 'canonical' }> & {
  source: CanonicalAutomationAssistantCronJobRecord
} {
  return isAssistantCronOnboardingFollowupJob(job) &&
    !isCurrentMurphOnboardingFollowupAutomation(job.source)
}

function emitAssistantCronOnboardingFollowupCompletedEvent(input: {
  diagnostic: AssistantCronOnboardingFollowupDiagnostic | null
  notificationDecisionKind: string | null
  notificationDeliveryOutcomeKind: string | null
  onEvent?: (event: AssistantRunEvent) => void
  run: AssistantCronRunRecord
}): void {
  if (!input.diagnostic) {
    return
  }

  input.onEvent?.({
    type: 'onboarding.followup.completed',
    details: 'onboarding follow-up occurrence completed',
    safeDetails: 'onboarding_followup_completed',
    failureContext: {
      activeUntil: input.diagnostic.activeUntil,
      authorityGate: input.diagnostic.authorityGate,
      occurrenceAt: input.diagnostic.occurrenceAt,
      notificationDecisionKind: input.notificationDecisionKind,
      notificationDeliveryOutcomeKind:
        input.notificationDeliveryOutcomeKind,
      onboardingStateCreatedAt:
        input.diagnostic.onboardingStateCreatedAt,
      onboardingStateReadError:
        input.diagnostic.onboardingStateReadError,
      onboardingStateSource: input.diagnostic.onboardingStateSource,
      onboardingStateStatus: input.diagnostic.onboardingStateStatus,
      onboardingStateUpdatedAt:
        input.diagnostic.onboardingStateUpdatedAt,
      runOutcome: input.run.outcome,
      runReason: input.run.reason,
      scheduleKind: input.diagnostic.scheduleKind,
    },
    providerKind: 'status',
    providerState: 'completed',
  })
}

function isResearchOrientedManagedAutomationCronJob(
  job: ResolvedAssistantCronJob,
): boolean {
  return (
    job.kind === 'canonical' &&
    job.source.kind === 'automation' &&
    MURPH_RESEARCH_ORIENTED_MANAGED_AUTOMATION_IDS.has(
      job.source.automationId,
    )
  )
}

type AssistantCronCanonicalSourceDisposition =
  | 'changed'
  | 'current'
  | 'inactive'

type AssistantCronCanonicalSourceAuthority =
  | { kind: 'current' }
  | {
      kind: Exclude<AssistantCronCanonicalSourceDisposition, 'current'>
      reason: string
    }

async function resolveAssistantCronCanonicalSourceAuthority(input: {
  job: ResolvedAssistantCronJob
  now: Date
  trigger: AssistantCronTrigger
  vault: string
}): Promise<AssistantCronCanonicalSourceAuthority> {
  if (
    input.job.kind !== 'canonical' ||
    input.job.source.kind !== 'automation'
  ) {
    return { kind: 'current' }
  }

  try {
    const result = await archiveAutomationIfActiveUntilElapsed({
      expectedUpdatedAt: input.job.source.updatedAt,
      lookup: input.job.source.automationId,
      now: input.now,
      vaultRoot: input.vault,
    })
    if (result.archived) {
      return {
        kind: 'inactive',
        reason: 'automation reached its activeUntil boundary',
      }
    }
    const manualRunOfPausedSource =
      input.trigger === 'manual' && input.job.source.status === 'paused'
    if (
      result.record.status !== 'active' &&
      !(manualRunOfPausedSource && result.record.status === 'paused')
    ) {
      return {
        kind: 'inactive',
        reason: `automation status changed to ${result.record.status}`,
      }
    }
    if (result.record.updatedAt !== input.job.source.updatedAt) {
      return {
        kind: 'changed',
        reason: 'automation changed after this occurrence was claimed',
      }
    }
    return { kind: 'current' }
  } catch (error) {
    if (isVaultError(error) && error.code === 'VAULT_AUTOMATION_MISSING') {
      return {
        kind: 'inactive',
        reason: 'automation was removed after this occurrence was claimed',
      }
    }
    throw error
  }
}

async function assertAssistantCronLifecycleNotificationStillAuthorized(input: {
  authorityGate: AssistantCronOnboardingFollowupDiagnostic['authorityGate']
  job: ResolvedAssistantCronJob
  onOnboardingFollowupDiagnostic?: (
    diagnostic: AssistantCronOnboardingFollowupDiagnostic
  ) => void
  occurrenceAt: string
  vault: string
}): Promise<void> {
  if (
    input.job.kind !== 'canonical' ||
    input.job.source.kind !== 'automation'
  ) {
    return
  }

  if (isAssistantCronOnboardingFollowupPredecessorJob(input.job)) {
    throw buildAssistantCronOnboardingFollowupReconciliationRequiredError()
  }

  const onboardingFollowup =
    await readAssistantCronOnboardingFollowupDiagnostic({
      authorityGate: input.authorityGate,
      job: input.job,
      occurrenceAt: input.occurrenceAt,
      vault: input.vault,
    })
  if (onboardingFollowup) {
    input.onOnboardingFollowupDiagnostic?.(onboardingFollowup.diagnostic)
  }
  if (onboardingFollowup?.error) {
    throw onboardingFollowup.error
  }
  if (
    onboardingFollowup?.diagnostic.onboardingStateStatus === 'completed'
  ) {
    throw new AssistantCronLifecycleNotificationInvalidatedError(
      ASSISTANT_CRON_ONBOARDING_FOLLOWUP_COMPLETED_ERROR,
    )
  }

  const onboardingAuthority =
    await runOnboardingGoalCheckinAuthorityPrecondition({
      automationId: input.job.source.automationId,
      occurrenceAt: input.occurrenceAt,
      vault: input.vault,
    })
  if (onboardingAuthority.kind === 'skip') {
    throw new AssistantCronLifecycleNotificationInvalidatedError(
      onboardingAuthority.reason,
    )
  }

  const result = await runExperimentLifecycleDeliveryAuthorityPrecondition({
    automationId: input.job.source.automationId,
    tags: input.job.source.tags,
    vault: input.vault,
  })
  if (result.kind === 'skip') {
    throw new AssistantCronLifecycleNotificationInvalidatedError(result.reason)
  }
}

function resolveAssistantCronOutboxAutomationAuthority(
  job: ResolvedAssistantCronJob,
): AssistantOutboxIntent['automationAuthority'] {
  if (job.kind !== 'canonical' || job.source.kind !== 'automation') {
    return null
  }

  // A manual run is a distinct, current user authorization for a paused job.
  // It intentionally does not inherit active automation lifecycle authority;
  // active jobs always carry their exact revision even when the first provider
  // attempt is immediate, because a transient failure can still enter outbox.
  if (job.source.status !== 'active') {
    return null
  }

  const supportSeriesId = resolveAssistantCronOutboxSupportSeriesId(
    job.source.tags,
  )

  return {
    automationId: job.source.automationId,
    expectedUpdatedAt: job.source.updatedAt,
    ...(supportSeriesId === null ? {} : { supportSeriesId }),
  }
}

function resolveAssistantCronOutboxAutomationContextReferences(
  job: ResolvedAssistantCronJob,
  deviceActivityAuthority: DeviceActivityParentAuthority,
): AssistantOutboxIntent['automationContextReferences'] {
  const contextReferences =
    job.kind === 'canonical' && job.source.kind === 'automation'
      ? job.source.contextReferences
      : deviceActivityAuthority.automationId === null
        ? []
        : deviceActivityAuthority.contextReferences

  return contextReferences.length === 0 ? null : [...contextReferences]
}

function resolveAssistantCronOutboxPlannedOccurrenceAt(input: {
  job: ResolvedAssistantCronJob
  occurrenceAt: string
}): string | null {
  if (
    input.job.kind !== 'canonical'
    || input.job.source.kind !== 'automation'
    || input.job.source.plannedOccurrenceOffsetMs === null
  ) {
    return null
  }

  const plannedOccurrenceAt = new Date(
    Date.parse(input.occurrenceAt) + input.job.source.plannedOccurrenceOffsetMs,
  )
  if (Number.isNaN(plannedOccurrenceAt.getTime())) {
    throw new TypeError('Automation planned occurrence is outside the supported date range.')
  }
  return plannedOccurrenceAt.toISOString()
}

function resolveAssistantCronOutboxSupportSeriesId(
  tags: readonly string[],
): string | null {
  const supportSeriesIds = [...new Set(
    tags
      .map((tag) => parseAutomationSupportSeriesTag(tag)?.seriesId ?? null)
      .filter((seriesId): seriesId is string => seriesId !== null),
  )]
  return supportSeriesIds.length === 1 ? supportSeriesIds[0]! : null
}

export function buildAssistantCronExecutionInstructions(
  job: ResolvedAssistantCronJob,
  deviceActivityAuthority: {
    automationId: string | null
    contextReferences: readonly AutomationContextReference[]
  },
  occurrenceAt: string | null = null,
  preparedJournal: PreparedJournalContext | null = null,
  prompt = job.job.prompt,
): string {
  const lastFailedAt = job.job.state.lastFailedAt
  const retryEvidence =
    !lastFailedAt ||
    !assistantCronTimestampIsLater(lastFailedAt, job.job.state.lastSucceededAt)
      ? null
      : `- Earlier attempt: one failed or ended without confirmed delivery at ${lastFailedAt}. This run is the next attempt. Do not read the lack of a reply to it as silence or non-adherence, and do not say the earlier message arrived.`
  const runFacts = [
    ...buildAssistantCronAutomationContextFacts(job, deviceActivityAuthority),
    buildAssistantCronIndependentAutomationAuthorityInstructions(job),
    buildAssistantCronRecurringReminderConversationInstructions(job),
    ...buildAssistantCronSupportScopeFacts(job),
    resolveAssistantCronNotificationResponsePolicy(job) === null
      ? null
      : '- Required message: this run must end with send_message. A skip is rejected.',
    retryEvidence,
  ].filter((fact): fact is string => fact !== null)
  const overlays = [
    preparedJournal?.instructions ?? buildMurphManagedJournalCalendarWindowInstructions(
      job.kind === 'canonical' && job.source.kind === 'automation' ? job.source.automationId : null,
      occurrenceAt,
    ),
    runFacts.length === 0
      ? null
      : [ASSISTANT_CRON_RUN_FACTS_HEADING, ...runFacts].join('\n'),
  ]
    .filter((section): section is string => section !== null)
  const providerSafeBase =
    stripAutomationAvailabilityConflictEvidenceForProvider(prompt)
  let availabilityBlock: string | null = null

  try {
    availabilityBlock = splitAutomationAvailabilityConflictBlock(
      prompt,
    ).block
  } catch {
    // Malformed evidence remains fail-open for delivery and provider-private.
    // Only a structurally valid block retains host skip authority below.
  }

  return [providerSafeBase, ...overlays, availabilityBlock]
    .filter((section): section is string => section !== null)
    .join('\n\n')
}

function buildAssistantCronAutomationContextFacts(
  job: ResolvedAssistantCronJob,
  deviceActivityAuthority: {
    automationId: string | null
    contextReferences: readonly AutomationContextReference[]
  },
): string[] {
  const context =
    job.kind === 'canonical'
      && job.source.kind === 'automation'
      && !assistantCronJobIsPreemptibleBackgroundMaintenance(job)
      ? {
          automationId: job.source.automationId,
          contextReferences: job.source.contextReferences,
        }
      : deviceActivityAuthority.automationId === null
        ? null
        : {
            automationId: deviceActivityAuthority.automationId,
            contextReferences: deviceActivityAuthority.contextReferences,
          }
  if (context === null) {
    return []
  }
  if (context.contextReferences.length === 0) {
    return [
      `- automationId: ${context.automationId}`,
      '- contextReferences: none supplied; do not guess a canonical record',
    ]
  }

  return [
    `- automationId: ${context.automationId}`,
    `- contextReferences: ${JSON.stringify(context.contextReferences)}`,
    '- Read each referenced record through the ordinary canonical read surface before relying on it, and change it only with the ordinary tools for that kind of record.',
    "- When the action depends on a linked plan, the plan as saved now decides the target. Resolve it from the occurrence local date and the plan's saved anchor, rotation, dated exceptions, and pause or skip conditions, not from this automation's title or instructions, earlier messages, or the delivery date. Do not reset a rotation because of a repeat, correction, or missed day. If the plan cannot be read or does not resolve one target, return `skip` instead of guessing or repairing it. A reminder that does not depend on the plan is unaffected.",
  ]
}

function buildAssistantCronIndependentAutomationAuthorityInstructions(
  job: ResolvedAssistantCronJob,
): string | null {
  if (
    job.kind !== 'canonical' ||
    job.source.kind !== 'automation' ||
    job.source.status !== 'active' ||
    job.source.supportKind !== null ||
    resolveMurphManagedAutomationOwnerScope(job.source.automationId) !== null ||
    job.source.tags.some((tag) => parseAutomationSupportSeriesTag(tag) !== null) ||
    // An optional follow-up is Murph's own check, not a request.
    Boolean(job.source.followUpSourceIntentId)
  ) {
    return null
  }

  return ASSISTANT_CRON_INDEPENDENT_AUTOMATION_AUTHORITY_INSTRUCTIONS
}

function buildAssistantCronSupportScopeFacts(
  job: ResolvedAssistantCronJob,
): string[] {
  // Weekly-digest metadata still participates in plan consent checks, but the
  // saved automation instructions own the provider-visible task.
  if (
    job.kind !== 'canonical' ||
    job.source.kind !== 'automation' ||
    job.source.supportKind === null ||
    job.source.supportKind === 'weekly_digest'
  ) {
    return []
  }

  const exactScope = job.source.supportKind === 'reminder'
    ? 'Send only the agreed reminder, including a consented first-session walkthrough when the instructions say so. Do not ask whether the action was done, and do not add a repair, accountability, or reflection question.'
    : job.source.supportKind === 'check_in'
      ? 'Ask at most one narrow check-in or repair question about the current plan. Do not widen it into a review, digest, or new coaching agenda.'
      : 'Give only the bounded review and ask exactly one question about what the member wants next; fold any question about whether the support helped into it. Offer the next-step options the saved instructions name; if they name none, ask whether to continue, modify, pause, stop, or escalate. Do not record or apply that decision in this turn, and do not add a recurring accountability loop.'

  return [
    `- Persisted support kind: ${job.source.supportKind}. This limits any broader repair or follow-up option in the saved instructions. ${exactScope}`,
  ]
}

export { ASSISTANT_CRON_RECURRING_REMINDER_CONVERSATION_INSTRUCTIONS }

function assistantCronUsesRecurringReminderConversation(
  job: ResolvedAssistantCronJob,
): boolean {
  if (job.kind !== 'canonical' || job.source.kind !== 'automation') {
    return false
  }

  return !(
    job.source.status !== 'active' ||
    (job.source.supportKind !== null && job.source.supportKind !== 'reminder') ||
    resolveMurphManagedAutomationOwnerScope(job.source.automationId) !== null ||
    job.source.schedule.kind === 'at'
  )
}

function buildAssistantCronRecurringReminderConversationInstructions(
  job: ResolvedAssistantCronJob,
): string | null {
  if (
    job.kind !== 'canonical' ||
    job.source.kind !== 'automation' ||
    !assistantCronUsesRecurringReminderConversation(job)
  ) {
    return null
  }

  return assistantCronScheduleHasSingleDailyTime(job.source.schedule)
    ? ASSISTANT_CRON_RECURRING_REMINDER_SINGLE_DAILY_TIME_INSTRUCTIONS
    : ASSISTANT_CRON_RECURRING_REMINDER_REPEATING_DAILY_INSTRUCTIONS
}

function assistantCronTimestampIsLater(
  candidate: string,
  reference: string | null | undefined,
): boolean {
  const candidateMs = Date.parse(candidate)
  const referenceMs = reference ? Date.parse(reference) : Number.NEGATIVE_INFINITY
  return Number.isFinite(candidateMs) && candidateMs > referenceMs
}

async function runAssistantCronAutomationPreconditions(input: {
  paths: AssistantStatePaths
  preparedJournal: PreparedJournalContext | null
  notificationExpired: boolean
  trigger: AssistantCronTrigger
  source: CanonicalAutomationAssistantCronJobRecord
  occurrenceAt: string
  vault: string
  executionContext: AssistantExecutionContext | null
  signal: AbortSignal
  skipReason: string | null
}): Promise<string | null> {
  let lifecycleSkipReason = input.skipReason
  // Route on the immutable automationId so a user-edited slug cannot
  // silently bypass the precondition.
  const onboardingAuthority =
    await runOnboardingGoalCheckinAuthorityPrecondition({
      automationId: input.source.automationId,
      occurrenceAt: input.occurrenceAt,
      vault: input.vault,
    })
  if (onboardingAuthority.kind === 'skip') {
    lifecycleSkipReason = onboardingAuthority.reason
  }
  const lifecycleResult =
    lifecycleSkipReason === null
      ? await runExperimentLifecycleOutcomePrecondition({
          automationId: input.source.automationId,
          tags: input.source.tags,
          vault: input.vault,
        })
      : null
  if (lifecycleResult?.kind === 'skip') {
    lifecycleSkipReason = lifecycleResult.reason
  }
  if (lifecycleSkipReason === null && input.trigger === 'scheduled'
    && await canSkipManagedAutomaticMealCloseout({
      automationId: input.source.automationId,
      occurrenceAt: input.occurrenceAt,
      signal: input.signal,
      timeZone: input.source.timeZone,
      vaultRoot: input.vault,
    })) {
    lifecycleSkipReason = 'No captured meals are awaiting closeout.'
  }
  // Expired runs still perform lifecycle cleanup, but must not probe inventory.
  if (lifecycleSkipReason === null && input.trigger === 'scheduled' && !input.notificationExpired
    && await canSkipManagedJournalConnectedContext({
      preparedAdmission: input.preparedJournal?.admission,
      automationId: input.source.automationId,
      signal: input.signal,
      vaultRoot: input.vault,
    })) {
    lifecycleSkipReason = 'No reminders or eligible connected context require reconciliation.'
  }
  if (lifecycleSkipReason === null && input.trigger === 'scheduled' && !input.notificationExpired) {
    const maintenanceEligibility = await evaluateManagedMaintenanceConsolidationEligibility({
      automationId: input.source.automationId,
      now: new Date(),
      occurrenceAt: input.occurrenceAt,
      paths: input.paths,
      signal: input.signal,
      vaultRoot: input.vault,
    })
    if (maintenanceEligibility.kind === 'skip') {
      lifecycleSkipReason = maintenanceEligibility.reason
    }
  }
  return lifecycleSkipReason
}

function resolveAssistantCronTurnServiceTier(input: {
  consecutiveFailures: number
  executionContext: AssistantExecutionContext | null
  job: ResolvedAssistantCronJob
  occurrenceAt: string
}): AssistantProviderServiceTier | null {
  // Hosted API-key turns only; dev/local Codex subscription auth has no tiers.
  if (!input.executionContext?.hosted) {
    return null
  }

  if (assistantCronJobIsPreemptibleBackgroundMaintenance(input.job)) {
    return 'flex'
  }

  // Only extended-window updates can spend five attempts on Flex without
  // placing their first Standard retry beyond the ordinary one-hour window.
  const flexAttemptLimit = input.job.kind === 'canonical'
    && input.job.source.kind === 'automation'
    && hasAssistantCronExtendedRetryWindow({
      occurrenceAt: input.occurrenceAt,
      source: input.job.source,
    }) ? 5 : 1
  return input.consecutiveFailures < flexAttemptLimit ? 'flex' : null
}

function resolveAssistantCronAutomationTargetOverride(
  job: ResolvedAssistantCronJob,
): AutomationQueryRecord['assistantTargetOverride'] | null {
  return job.kind === 'canonical' && job.source.kind === 'automation'
    ? job.source.assistantTargetOverride
    : null
}

export function resolveAssistantCronScheduledInvocationAuthority(input: {
  job: ResolvedAssistantCronJob
  occurrenceAt: string
  trigger: AssistantCronTrigger
}): HostedRuntimeScheduledAutomationAuthority | null {
  if (
    input.trigger !== 'scheduled' ||
    input.job.kind !== 'canonical' ||
    input.job.source.kind !== 'automation'
  ) {
    return null
  }
  return {
    automationId: input.job.source.automationId,
    occurrenceAt: input.occurrenceAt,
  }
}

function resolveAssistantCronScheduledGroupEmailAuthority(input: {
  job: ResolvedAssistantCronJob
  occurrenceAt: string
  trigger: AssistantCronTrigger
}): HostedRuntimeGroupEmailScheduledAuthority | null {
  if (
    input.trigger !== 'scheduled' ||
    input.job.kind !== 'canonical' ||
    input.job.source.kind !== 'automation' ||
    input.job.source.schedule.kind !== 'cron' ||
    input.job.source.route.threadIsDirect !== false ||
    (
      input.job.source.route.channel !== 'linq' &&
      input.job.source.route.channel !== 'telegram'
    )
  ) {
    return null
  }

  return {
    automationId: input.job.source.automationId,
    occurrenceAt: input.occurrenceAt,
  }
}

function resolveAssistantCronGroupEmailPendingDeliveryIntentId(
  result: Awaited<ReturnType<typeof sendAssistantNotificationLocal>>,
): string | null {
  const expectations = result.postTurnDeliveryExpectations
  const intentId = expectations?.groupEmailPendingDeliveryIntentId ?? null
  return expectations?.groupEmailSendResult?.status === 'accepted'
    && intentId
    && intentId.trim().length > 0
    ? intentId
    : null
}

function assistantCronGroupEmailAttemptFailed(
  result: Awaited<ReturnType<typeof sendAssistantNotificationLocal>>,
): boolean {
  const sendResult = result.postTurnDeliveryExpectations?.groupEmailSendResult
  if (!sendResult) {
    return false
  }
  if (sendResult.status === 'unavailable') {
    return true
  }
  if (
    sendResult.status === 'partial_failure'
    && sendResult.sentRecipientCount === 0
  ) {
    return true
  }
  return sendResult.status === 'accepted'
    && resolveAssistantCronGroupEmailPendingDeliveryIntentId(result) === null
}

function resolveAssistantCronNotificationResponsePolicy(
  job: ResolvedAssistantCronJob,
): { kind: 'require_send' } | null {
  return job.job.clinicalChange || listAssistantCronNotificationTags(job).includes(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    ? { kind: 'require_send' }
    : null
}

function resolveAssistantCronNotificationTurnPolicy(
  job: ResolvedAssistantCronJob,
): AssistantNotificationTurnPolicy | null {
  const policy = resolveAssistantCronBackgroundMaintenancePolicy(job)
  if (policy) {
    return {
      kind: 'maintenance-exact-skip',
      maintenanceProfile: policy.profile,
      privateSummary: policy.privateSummary,
    }
  }

  return null
}

function assistantCronDeviceActivitySkipConsumesOccurrence(input: {
  decision: AssistantNotificationResult['decision']
  deliveryOutcome: AssistantDeliveryOutcome | null
  job: ResolvedAssistantCronJob
}): boolean {
  return (
    input.decision?.kind === 'skip' &&
    input.deliveryOutcome === null &&
    readAssistantDeviceActivityCronJobMetadata(input.job.job.name) !== null
  )
}

function buildAssistantCronDeviceActivityDeliveryIdempotencyKey(input: {
  job: AssistantCronJob
  trigger: AssistantCronTrigger
}): string | null {
  const metadata = readAssistantDeviceActivityCronJobMetadata(input.job.name)
  const dueAt = normalizeNullableString(input.job.state.nextRunAt)
  if (!metadata || input.trigger !== 'scheduled' || !dueAt) {
    return null
  }

  return buildAssistantDeviceActivityDeliveryIdempotencyKey({
    discriminator: {
      operation: 'assistant-device-activity-notification',
    },
    metadata,
  })
}

function listAssistantCronNotificationTags(
  job: ResolvedAssistantCronJob,
): readonly string[] {
  if (job.kind === 'canonical' && job.source.kind === 'automation') {
    return job.source.tags
  }

  return []
}

function finalizeAssistantCronJobAfterRun(input: {
  failureConsumesOccurrence: boolean
  finishedAt: string
  foregroundYielded: boolean
  job: AssistantCronJob
  pendingDeliveryIntentId: string | null
  responseSessionId: string | null
  run: AssistantCronRunRecord
}): AssistantCronJob {
  const consumedOccurrence = assistantCronRunConsumedOccurrence(
    input.run,
    input.pendingDeliveryIntentId,
    input.failureConsumesOccurrence,
  )
  const pendingDelivery = input.run.outcome === 'delivery_pending'
    && input.pendingDeliveryIntentId !== null
  const shouldAutoBindSession = !input.foregroundYielded
    && (consumedOccurrence || pendingDelivery)
    && input.responseSessionId !== null
    && !assistantCronJobHasStableSessionLocator(input.job)
  let nextRunAt = input.job.state.nextRunAt
  if (input.foregroundYielded) {
    nextRunAt = computeAssistantCronForegroundYieldRetryAt(input.finishedAt)
  } else if (consumedOccurrence) {
    nextRunAt = resolveAssistantCronNextRunAfterSuccess(input.job, new Date(input.finishedAt))
  } else if (pendingDelivery) {
    nextRunAt = null
  } else if (input.job.enabled) {
    nextRunAt = new Date(Date.parse(input.finishedAt)
      + resolveAssistantCronFailureBackoffMs(input.job.state.consecutiveFailures + 1)).toISOString()
  }

  return assistantCronJobSchema.parse({
    ...input.job,
    enabled: !input.foregroundYielded && consumedOccurrence
      && input.job.schedule.kind === 'at' && input.job.keepAfterRun
      ? false
      : input.job.enabled,
    target: shouldAutoBindSession
      ? { ...input.job.target, sessionId: input.responseSessionId }
      : input.job.target,
    updatedAt: input.finishedAt,
    state: {
      ...input.job.state,
      ...finalizeAssistantCronOccurrenceState({
        ...input, consumedOccurrence,
        consecutiveFailures: input.job.state.consecutiveFailures,
      }),
      nextRunAt,
    },
  })
}

// Both persistence representations use the same execution-result transition.
// Each owner supplies its own occurrence cursor, schedule and session policy.
function finalizeAssistantCronOccurrenceState(input: {
  consecutiveFailures: number
  consumedOccurrence: boolean
  finishedAt: string
  foregroundYielded: boolean
  pendingDeliveryIntentId: string | null
  run: AssistantCronRunRecord
}) {
  const state = { runningAt: null, runningPid: null, lastRunAt: input.finishedAt }
  if (input.foregroundYielded) return state
  if (input.consumedOccurrence) {
    return {
      ...state,
      ...(input.run.outcome === 'failed' || input.run.outcome === 'expired'
        ? { lastFailedAt: input.finishedAt, lastError: input.run.error }
        : { lastSucceededAt: input.finishedAt, lastError: null }),
      consecutiveFailures: 0,
    }
  }
  if (input.run.outcome === 'delivery_pending' && input.pendingDeliveryIntentId !== null) {
    return { ...state, lastError: null, pendingDeliveryIntentId: input.pendingDeliveryIntentId }
  }
  return {
    ...state,
    lastFailedAt: input.finishedAt,
    lastError: input.run.error,
    consecutiveFailures: input.consecutiveFailures + 1,
  }
}

function shouldRemoveAssistantCronJobAfterRun(
  job: AssistantCronJob,
  run: AssistantCronRunRecord,
  pendingDeliveryIntentId: string | null,
  failureConsumesOccurrence = false,
): boolean {
  return (
    job.schedule.kind === 'at' &&
    !job.keepAfterRun &&
    assistantCronRunConsumedOccurrence(
      run,
      pendingDeliveryIntentId,
      failureConsumesOccurrence,
    )
  )
}

// A stale-skipped wake consumes its occurrence like a success so one-shots
// archive and recurring schedules advance; a delivery-queued skip keeps the
// occurrence pending until the outbound delivery confirms. Terminal delivery
// failures normally consume the occurrence while remaining failed for
// observability. Automations explicitly requiring delivery keep the occurrence
// retryable until their finite activeUntil boundary.
function assistantCronRunConsumedOccurrence(
  run: AssistantCronRunRecord,
  pendingDeliveryIntentId: string | null,
  failureConsumesOccurrence = false,
): boolean {
  return (
    run.outcome === 'delivered' ||
    run.outcome === 'no_op' ||
    run.outcome === 'expired' ||
    run.outcome === 'skipped_gate' ||
    (failureConsumesOccurrence && run.outcome === 'failed')
  )
}

function assistantCronDeliveryFailureConsumesOccurrence(
  error: unknown,
  job: ResolvedAssistantCronJob,
): boolean {
  if (!assistantCronErrorHasNotificationDeliveryStage(error)) {
    return false
  }
  if (normalizeAssistantDeliveryError(error).code === 'ASSISTANT_FOLLOW_UP_CONTEXT_CHANGED'
    && job.kind === 'canonical' && job.source.kind === 'automation'
    && job.source.followUpSourceIntentId && job.source.activeUntil
    && Date.now() < Date.parse(job.source.activeUntil)) return false
  if (assistantDeliveryErrorPreventsFreshIntentRetry(error)) {
    return true
  }
  return !isAssistantOutboxRetryableError(error) &&
    !assistantCronRequiredDeliveryCanRetry(job, new Date())
}

function assistantCronRequiredDeliveryCanRetry(
  job: ResolvedAssistantCronJob,
  now: Date,
): boolean {
  if (
    !listAssistantCronNotificationTags(job).includes(
      ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG,
    )
  ) {
    return false
  }

  return (
    job.kind === 'canonical' &&
    job.source.kind === 'automation' &&
    job.source.activeUntil !== null &&
    Number.isFinite(Date.parse(job.source.activeUntil)) &&
    now.getTime() < Date.parse(job.source.activeUntil)
  )
}

function assistantCronErrorHasNotificationDeliveryStage(error: unknown): boolean {
  const details = readAssistantCronErrorRecord(readAssistantCronErrorRecord(error)?.details)
  return details?.assistantNotificationStage === 'delivery'
}

function readAssistantCronErrorCode(error: unknown): string | null {
  if (error instanceof VaultCliError) {
    return error.code
  }
  const code = readAssistantCronErrorRecord(error)?.code
  const normalized = typeof code === 'string' ? code.trim() : ''
  return normalized.length > 0 ? normalized : null
}

function readAssistantCronErrorRecord(
  value: unknown,
): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function finalizeCanonicalAssistantCronRuntimeAfterRun(input: {
  failureConsumesOccurrence: boolean
  finishedAt: string
  foregroundYielded: boolean
  pendingDeliveryIntentId: string | null
  responseSessionId: string | null
  run: AssistantCronRunRecord
  runtimeState: AssistantCronCanonicalRuntimeRecord
  source: CanonicalAssistantCronJobRecord
}): AssistantCronCanonicalRuntimeRecord {
  const consumedOccurrence = assistantCronRunConsumedOccurrence(
    input.run,
    input.pendingDeliveryIntentId,
    input.failureConsumesOccurrence,
  )
  const pendingDelivery = input.run.outcome === 'delivery_pending'
    && input.pendingDeliveryIntentId !== null
  let pendingOccurrenceAt = input.runtimeState.state.pendingOccurrenceAt
  let retryAfterAt: string | null = null
  if (input.foregroundYielded) {
    pendingOccurrenceAt ??= resolveCanonicalAssistantCronOccurrenceAt(input.source, input.runtimeState)
    retryAfterAt = computeAssistantCronForegroundYieldRetryAt(input.finishedAt)
  } else if (consumedOccurrence) {
    pendingOccurrenceAt = null
  } else if (!pendingDelivery) {
    pendingOccurrenceAt ??= resolveCanonicalAssistantCronOccurrenceAt(input.source, input.runtimeState)
    if (isCanonicalAssistantCronSourceEnabled(input.source)) {
      retryAfterAt = new Date(Date.parse(input.finishedAt)
        + resolveAssistantCronFailureBackoffMs(input.runtimeState.state.consecutiveFailures + 1)).toISOString()
    }
  }

  return {
    ...input.runtimeState,
    sessionId: !input.foregroundYielded && (consumedOccurrence || pendingDelivery)
      ? input.responseSessionId ?? input.runtimeState.sessionId
      : input.runtimeState.sessionId,
    updatedAt: input.finishedAt,
    state: {
      ...input.runtimeState.state,
      ...finalizeAssistantCronOccurrenceState({
        ...input, consumedOccurrence,
        consecutiveFailures: input.runtimeState.state.consecutiveFailures,
      }),
      runningClaimId: null,
      pendingOccurrenceAt,
      retryAfterAt,
    },
  }
}

function assistantCronJobHasStableSessionLocator(job: AssistantCronJob): boolean {
  return Boolean(
    job.target.sessionId ||
      job.target.alias ||
      (job.target.channel &&
        (job.target.participantId || job.target.threadId)),
  )
}

async function resolveDeviceActivityParentAuthority(input: {
  job: ResolvedAssistantCronJob
  vault: string
}): Promise<{
  assistantTargetOverride: AutomationQueryRecord['assistantTargetOverride'] | null
  automationId: string | null
  contextReferences: readonly AutomationContextReference[]
  error: string | null
  route: AutomationQueryRecord['route'] | null
}> {
  if (input.job.kind !== 'local') {
    return {
      assistantTargetOverride: null,
      automationId: null,
      contextReferences: [],
      error: null,
      route: null,
    }
  }

  const metadata = readAssistantDeviceActivityCronJobMetadata(input.job.job.name)
  if (!metadata) {
    return {
      assistantTargetOverride: null,
      automationId: null,
      contextReferences: [],
      error: null,
      route: null,
    }
  }

  const readParent = await readAssistantDeviceActivityParentAutomation({
    metadata,
    vault: input.vault,
  })
  const archivalNow = new Date()
  const parentAfterArchival =
    readParent?.activeUntil &&
    archivalNow.getTime() >= Date.parse(readParent.activeUntil)
      ? (await archiveAutomationIfActiveUntilElapsed({
          expectedUpdatedAt: readParent.updatedAt,
          lookup: readParent.automationId,
          now: archivalNow,
          vaultRoot: input.vault,
        })).record
      : readParent
  // Validate whatever archival returned: a concurrent cursor write makes it
  // decline and hand back a still-active record whose deadline has passed.
  const parentAutomation = resolveAssistantDeviceActivityParentValidity({
    metadata,
    now: new Date(),
    parent: parentAfterArchival,
  })
  if (
    !parentAutomation ||
    !assistantCronTargetMatchesAutomationRoute(input.job.job.target, parentAutomation.route)
  ) {
    return {
      assistantTargetOverride: null,
      automationId: null,
      contextReferences: [],
      error: ASSISTANT_DEVICE_ACTIVITY_AUTHORITY_STALE_ERROR,
      route: null,
    }
  }

  return {
    assistantTargetOverride: parentAutomation.assistantTargetOverride,
    automationId: parentAutomation.automationId,
    contextReferences: [...(parentAutomation.contextReferences ?? [])],
    error: null,
    route: parentAutomation.route,
  }
}

function assistantCronTargetMatchesAutomationRoute(
  target: AssistantCronJob['target'],
  route: AutomationQueryRecord['route'],
): boolean {
  return target.channel === route.channel &&
    JSON.stringify(target.deliverySource) === JSON.stringify(route.deliverySource) &&
    target.deliveryTarget === route.deliveryTarget &&
    target.identityId === route.identityId &&
    target.participantId === route.participantId &&
    target.threadId === route.threadId &&
    (
      (target.threadIsDirect ?? null) === (route.threadIsDirect ?? null) ||
      (
        !Object.hasOwn(target, 'threadIsDirect') &&
        typeof route.threadIsDirect === 'boolean'
      )
    )
}

function truncateAssistantCronResponse(response: string | null): string | null {
  if (response === null) {
    return null
  }

  return response.slice(0, ASSISTANT_CRON_MAX_RESPONSE_LENGTH)
}

function normalizeAssistantCronRunReason(reason: string): string {
  const normalized = reason.trim().replace(/\s+/gu, '_').slice(0, 120)
  return normalized.length > 0 ? normalized : 'unknown'
}

function resolveStaleAssistantCronNotificationError(input: {
  job: ResolvedAssistantCronJob
  trigger: AssistantCronTrigger
  nowIso: string
  occurrenceAt: string
}): { latenessMinutes: number; message: string } | null {
  if (input.trigger !== 'scheduled' || assistantCronJobIsPreemptibleBackgroundMaintenance(input.job) || input.job.job.scheduledLog) {
    return null
  }

  const now = new Date(input.nowIso)
  const deliverable = input.job.kind === 'canonical'
    ? isCanonicalAssistantCronNotificationOccurrenceDeliverable({
        now,
        occurrenceAt: input.occurrenceAt,
        source: input.job.source,
      })
    : isAssistantCronNotificationOccurrenceFresh({
        now,
        occurrenceAt: input.occurrenceAt,
      })
  if (deliverable) {
    return null
  }

  const ageMs = now.getTime() - Date.parse(input.occurrenceAt)
  const lateMinutes = Math.floor(ageMs / 60_000)
  return {
    latenessMinutes: lateMinutes,
    message:
      `${ASSISTANT_CRON_NOTIFICATION_EXPIRED_ERROR} Scheduled occurrence was ${lateMinutes} minute(s) late.`,
  }
}

function emitAssistantCronOccurrenceExpiredEvent(input: {
  job: ResolvedAssistantCronJob
  latenessMinutes: number
  onEvent?: (event: AssistantRunEvent) => void
  occurrenceAt: string
}): void {
  const automationSlug = resolveAssistantCronAutomationSlug(input.job)
  if (!automationSlug) {
    return
  }

  input.onEvent?.({
    type: 'cron.occurrence.expired',
    details: 'scheduled occurrence expired before delivery',
    safeDetails: 'cron_occurrence_expired',
    failureContext: {
      automationSlug,
      latenessMinutes: input.latenessMinutes,
      occurrenceAt: input.occurrenceAt,
      priorFailureCount: input.job.job.state.consecutiveFailures,
    },
    providerKind: 'status',
    providerState: 'completed',
  })
}

function resolveAssistantCronAutomationSlug(
  job: ResolvedAssistantCronJob,
): string | null {
  if (job.kind !== 'canonical' || job.source.kind !== 'automation') {
    return null
  }

  return normalizeAssistantCronAutomationSlug(job.source.slug) ??
    normalizeAssistantCronAutomationSlug(job.job.name)
}

function normalizeAssistantCronAutomationSlug(value: string | null | undefined): string | null {
  const normalized = value
    ?.trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  return normalized && normalized.length > 0 ? normalized : null
}

function assistantCronExecutionDeliveryTargetProfile(input: {
  deliveryDispatchMode?: AssistantOutboxDispatchMode
  executionContext?: AssistantExecutionContext | null
}): 'hosted' | 'local' {
  const isHostedExecution =
    normalizeNullableString(input.executionContext?.hosted?.memberId) !== null
  return isHostedExecution ? 'hosted' : 'local'
}

function scopeAssistantCronAutomationTool(input: {
  executionContext: AssistantExecutionContext | null | undefined
  target: AssistantCronJob['target']
  authorizedDelivery: AssistantCronAuthorizedNotificationDelivery
  routeAuthorityVerified: boolean
}): AssistantExecutionContext {
  const { route, conversationThreadId } = input.authorizedDelivery
  const deliveryTarget = route.bindingDelivery?.target ?? route.deliveryTarget
  return scopeAssistantAutomationToolToRoute({
    executionContext: input.executionContext ?? { hosted: null },
    route: input.routeAuthorityVerified && input.target.channel && deliveryTarget
      ? {
          channel: input.target.channel,
          deliveryTarget,
          identityId: input.target.identityId,
          participantId: input.target.participantId,
          threadId: conversationThreadId ?? input.target.threadId,
          threadIsDirect: route.threadIsDirect,
        }
      : null,
  })
}

function scopeAssistantCronScheduledGroupTools(input: {
  channel: string | null
  executionContext: AssistantExecutionContext | null | undefined
  route: ReturnType<typeof resolveAssistantCronNotificationDeliveryRoute>
  routeAuthorityVerified: boolean
  scheduledInvocationAuthority: HostedRuntimeScheduledAutomationAuthority | null
}): AssistantExecutionContext | null | undefined {
  const hosted = input.executionContext?.hosted
  if (
    !hosted ||
    input.routeAuthorityVerified !== true ||
    (input.channel !== 'linq' && input.channel !== 'telegram') ||
    input.route.threadIsDirect !== false
  ) {
    return input.executionContext
  }

  const {
    createScheduledGroupTools,
    groupPermissionOfferTool: _unscopedGroupPermissionOfferTool,
    groupSharedReader: _unscopedGroupSharedReader,
    groupTool: _unscopedGroupTool,
    ...hostedWithoutScheduledGroupTools
  } = hosted
  void _unscopedGroupPermissionOfferTool
  void _unscopedGroupSharedReader
  void _unscopedGroupTool
  const unscopedExecutionContext: AssistantExecutionContext = {
    hosted: hostedWithoutScheduledGroupTools,
  }
  if (!input.scheduledInvocationAuthority) {
    return unscopedExecutionContext
  }
  const target = normalizeNullableString(
    input.route.bindingDelivery?.target ?? input.route.deliveryTarget,
  )
  if (!target || typeof createScheduledGroupTools !== 'function') {
    return unscopedExecutionContext
  }

  let scheduledGroupTools: ReturnType<typeof createScheduledGroupTools>
  try {
    scheduledGroupTools = createScheduledGroupTools({
      channel: input.channel,
      target,
      threadIsDirect: false,
    })
  } catch {
    return unscopedExecutionContext
  }
  if (!scheduledGroupTools) {
    return unscopedExecutionContext
  }
  return {
    hosted: {
      ...hostedWithoutScheduledGroupTools,
      ...scheduledGroupTools,
    },
  }
}

type AssistantCronAuthorizedNotificationDelivery = Awaited<
  ReturnType<typeof resolveAssistantCronAuthorizedNotificationDeliveryRoute>
>

type AssistantCronManagedOwnerAuthorization =
  | { kind: 'unmanaged' }
  | { kind: 'expired_refusal' }
  | {
      archivedSource?: boolean
      kind: 'mismatch'
      pausedSource?: Extract<CanonicalAssistantCronJobRecord, { kind: 'automation' }>
    }
  | { kind: 'retired' }
  | {
      authorizedDelivery: AssistantCronAuthorizedNotificationDelivery
      channel: string | null
      automationId: string
      kind: 'authorized'
      manualTargetOverride?: AssistantCronJob['target']
      ownerScope: 'member' | 'authenticated-group'
      recoveredSource?: Extract<CanonicalAssistantCronJobRecord, { kind: 'automation' }>
      target: string | null
      threadIsDirect: boolean | null
    }

function resolveManagedOwnerSkipReason(
  authorization: AssistantCronManagedOwnerAuthorization,
): string | null {
  if (authorization.kind === 'mismatch') {
    return ASSISTANT_CRON_MANAGED_OWNER_SCOPE_MISMATCH_ERROR
  }
  if (authorization.kind === 'retired') {
    return ASSISTANT_CRON_MANAGED_AUTOMATION_RETIRED_ERROR
  }
  return null
}

function resolveManagedOwnerRouteUpdate(input: {
  authorization: AssistantCronManagedOwnerAuthorization
  job: ResolvedAssistantCronJob
  target: AssistantCronJob['target']
}): {
  archived: boolean
  job: ResolvedAssistantCronJob
  manualOverride: boolean
  rebound: boolean
  target: AssistantCronJob['target']
} {
  if (input.job.kind !== 'canonical' || input.job.source.kind !== 'automation') {
    return { archived: false, job: input.job, manualOverride: false, rebound: false, target: input.target }
  }
  if (input.authorization.kind === 'authorized' && input.authorization.recoveredSource) {
    const reboundRuntimeState = {
      ...input.job.runtimeState,
      alias: null,
      sessionId: null,
    }
    const nextJob: ResolvedAssistantCronJob = {
      ...input.job,
      job: projectCanonicalAssistantCronJob({
        runtimeState: reboundRuntimeState,
        source: input.authorization.recoveredSource,
      }),
      runtimeState: reboundRuntimeState,
      source: input.authorization.recoveredSource,
    }
    return {
      archived: false,
      job: nextJob,
      manualOverride: false,
      rebound: true,
      target: nextJob.job.target,
    }
  }
  if (input.authorization.kind === 'authorized' && input.authorization.manualTargetOverride) {
    const manualTarget = input.authorization.manualTargetOverride
    return {
      archived: false,
      job: {
        ...input.job,
        job: {
          ...input.job.job,
          target: manualTarget,
        },
      },
      manualOverride: true,
      rebound: false,
      target: manualTarget,
    }
  }
  if (input.authorization.kind === 'mismatch' && input.authorization.pausedSource) {
    const nextJob: ResolvedAssistantCronJob = {
      ...input.job,
      job: projectCanonicalAssistantCronJob({
        runtimeState: input.job.runtimeState,
        source: input.authorization.pausedSource,
      }),
      source: input.authorization.pausedSource,
    }
    return {
      archived: false,
      job: nextJob,
      manualOverride: false,
      rebound: false,
      target: input.target,
    }
  }
  return {
    archived: input.authorization.kind === 'mismatch' && input.authorization.archivedSource === true,
    job: input.job,
    manualOverride: false,
    rebound: false,
    target: input.target,
  }
}

async function resolveAssistantCronManagedOwnerAuthorization(input: {
  allowRouteRecovery?: boolean
  executionContext: AssistantExecutionContext | null
  job: ResolvedAssistantCronJob
  occurrenceExpired?: boolean
  signal: AbortSignal
  target: AssistantCronJob['target']
  vault?: string
}): Promise<AssistantCronManagedOwnerAuthorization> {
  if (
    input.job.kind !== 'canonical' ||
    input.job.source.kind !== 'automation'
  ) {
    return { kind: 'unmanaged' }
  }
  if (isRetiredMurphManagedAutomationId(input.job.source.automationId)) {
    return { kind: 'retired' }
  }

  // Only immutable current built-in or explicitly registered dynamic identities
  // carry hidden owner policy. Other dynamic lifecycle seeds deliberately remain
  // on their existing path until their source can expose an exact identity
  // resolver; tags, slugs, and prompt text are never authority.
  const ownerScope = resolveMurphManagedAutomationOwnerScope(
    input.job.source.automationId,
  )
  if (!ownerScope) {
    return { kind: 'unmanaged' }
  }
  const declaredRoute = resolveAssistantCronNotificationDeliveryRoute(
    input.target,
  )
  if (
    ownerScope === 'authenticated-group' &&
    !assistantCronManagedRouteIsAuthenticatedGroup({
      channel: input.target.channel,
      threadIsDirect: declaredRoute.threadIsDirect,
    })
  ) {
    return { kind: 'mismatch' }
  }
  if (
    ownerScope === 'member' &&
    declaredRoute.threadIsDirect === false
  ) {
    return { kind: 'mismatch' }
  }

  let authorizedDelivery: Awaited<
    ReturnType<typeof resolveAssistantCronAuthorizedNotificationDeliveryRoute>
  >
  if (
    ownerScope === 'authenticated-group'
    || !assistantCronJobIsPreemptibleBackgroundMaintenance(input.job)
  ) {
    try {
      authorizedDelivery =
        await resolveAssistantCronAuthorizedNotificationDeliveryRoute({
          executionContext: input.executionContext,
          signal: input.signal,
          target: input.target,
        })
    } catch (error) {
      // Web refuses a Linq route this runtime no longer owns (no private
      // chat, or a group thread it left). On initial authorization, recover
      // member jobs onto any live direct route or pause until the member
      // returns, and archive orphaned left-group automations.
      if (isHostedLinqRouteAuthorityMismatchError(input.target.channel, error)) {
        return await recoverOrSuspendRefusedManagedLinqRoute({
          allowRouteRecovery: input.allowRouteRecovery,
          declaredRoute,
          executionContext: input.executionContext,
          groupRouteConfirmedOrphaned:
            readAssistantCronErrorCode(error) === HOSTED_LINQ_GROUP_ROUTE_ORPHANED,
          occurrenceExpired: input.occurrenceExpired === true,
          ownerScope,
          signal: input.signal,
          source: input.job.source,
          target: input.target,
          vault: input.vault,
        })
      }
      throw error
    }
  } else {
    authorizedDelivery = {
      conversationThreadId: null,
      deliveryPosture: null,
      externalThreadRouteAuthority: null,
      route: declaredRoute,
    }
  }
  const route = authorizedDelivery.route
  const channel = normalizeNullableString(input.target.channel)?.toLowerCase() ?? null
  const target = normalizeNullableString(
    route.bindingDelivery?.target ?? route.deliveryTarget,
  )
  const ownerMatches = ownerScope === 'authenticated-group'
    ? assistantCronManagedRouteIsAuthenticatedGroup({
        channel,
        threadIsDirect: route.threadIsDirect,
      }) && target !== null
    : route.threadIsDirect !== false
  if (!ownerMatches) {
    return { kind: 'mismatch' }
  }

  return {
    authorizedDelivery,
    automationId: input.job.source.automationId,
    channel,
    kind: 'authorized',
    ownerScope,
    target,
    threadIsDirect: route.threadIsDirect,
  }
}

function buildPersistedCanonicalCronRuntimeState(input: {
  currentRuntimeState: AssistantCronCanonicalRuntimeRecord
  finishedAt: string
  managedRouteManualOverride: boolean
  managedRouteRebound: boolean
  sessionId: string | null
  source: CanonicalAssistantCronJobRecord
  updatedRuntimeState: AssistantCronCanonicalRuntimeRecord
  usesSessionPin: boolean
}): AssistantCronCanonicalRuntimeRecord {
  // A manual-only target override must not overwrite the saved route's
  // continuity alias or session pin with a session from another channel.
  if (input.managedRouteManualOverride) {
    return {
      ...input.currentRuntimeState,
      alias: input.currentRuntimeState.alias,
      sessionId: input.currentRuntimeState.sessionId,
      updatedAt: input.finishedAt,
      state: input.updatedRuntimeState.state,
    }
  }
  // Aliases are explicit creation-time bindings and survive preserve runs;
  // only the automatic session pin is gated by the conversation key.
  const preserveAlias =
    !input.managedRouteRebound &&
    input.source.kind === 'automation' &&
    input.source.continuityPolicy === 'preserve'
  const nextSessionId = input.usesSessionPin
    ? (input.managedRouteRebound ? input.sessionId : input.updatedRuntimeState.sessionId)
    : null
  return {
    ...input.currentRuntimeState,
    alias: preserveAlias ? input.updatedRuntimeState.alias : null,
    sessionId: nextSessionId,
    updatedAt: input.finishedAt,
    state: input.updatedRuntimeState.state,
  }
}

function shouldDropCanonicalCronRuntimeRecord(
  disposition: AssistantCronCanonicalSourceDisposition,
  managedRouteArchived: boolean,
): boolean {
  return disposition === 'inactive' || managedRouteArchived
}

function isHostedLinqRouteAuthorityMismatchError(
  channel: string | null | undefined,
  error: unknown,
): boolean {
  const code = readAssistantCronErrorCode(error)
  return channel === 'linq' && (
    code === HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH
    || code === HOSTED_LINQ_GROUP_ROUTE_ORPHANED
  )
}

async function readMemberCandidateNotificationRoutes(
  hosted: AssistantExecutionContext['hosted'] | undefined,
  signal: AbortSignal,
): Promise<readonly AutomationRoute[] | null> {
  if (typeof hosted?.resolveMemberNotificationRoutes === 'function') {
    return await hosted.resolveMemberNotificationRoutes({ signal })
  }
  if (typeof hosted?.resolveMemberNotificationRoute === 'function') {
    const route = await hosted.resolveMemberNotificationRoute({ signal })
    return route ? [route] : []
  }
  return null
}

async function recoverOrSuspendRefusedManagedLinqRoute(input: {
  allowRouteRecovery?: boolean
  declaredRoute: ReturnType<typeof resolveAssistantCronNotificationDeliveryRoute>
  executionContext: AssistantExecutionContext | null
  groupRouteConfirmedOrphaned?: boolean
  occurrenceExpired?: boolean
  ownerScope: 'member' | 'authenticated-group'
  signal: AbortSignal
  source: Extract<CanonicalAssistantCronJobRecord, { kind: 'automation' }>
  target: AssistantCronJob['target']
  vault?: string
}): Promise<AssistantCronManagedOwnerAuthorization> {
  if (input.allowRouteRecovery !== true || !input.vault) {
    return { kind: 'mismatch' }
  }
  if (input.ownerScope === 'authenticated-group') {
    // Only archive when Web explicitly confirms the group container has no live
    // Linq route; a generic refusal (including mixed-version Web) skips safely.
    if (input.groupRouteConfirmedOrphaned !== true || input.source.status !== 'active') {
      return { kind: 'mismatch' }
    }
    const archived = await patchManagedAutomationRouteStateBestEffort({
      expectedUpdatedAt: input.source.updatedAt,
      lookup: input.source.automationId,
      status: 'archived',
      vault: input.vault,
    })
    return { archivedSource: archived !== null, kind: 'mismatch' }
  }

  let liveRoutes: readonly AutomationRoute[] | null
  let recovered: AssistantCronManagedOwnerAuthorization | 'pause'
  try {
    liveRoutes = await readMemberCandidateNotificationRoutes(
      input.executionContext?.hosted,
      input.signal,
    )
    if (liveRoutes === null) {
      return { kind: 'mismatch' }
    }
    recovered = await tryRecoverRefusedMemberManagedLinqRoute({
      declaredRoute: input.declaredRoute,
      executionContext: input.executionContext,
      liveRoutes,
      signal: input.signal,
      source: input.source,
      target: input.target,
      vault: input.vault,
    })
  } catch (error) {
    // Once the occurrence's delivery window has already expired, do not pin
    // the schedule indefinitely behind a transient route lookup error; skip
    // managed preconditions and let the stale-occurrence expiry path finalize.
    if (input.occurrenceExpired === true) {
      return { kind: 'expired_refusal' }
    }
    throw error
  }
  if (recovered !== 'pause') {
    return recovered
  }

  // Only transition active records into a host route-unavailable pause; a
  // manual run of a user-paused automation must leave that user pause intact.
  if (input.source.status !== 'active') {
    return { kind: 'mismatch' }
  }
  const paused = await pauseAutomationForUnavailableRoute({
    expectedUpdatedAt: input.source.updatedAt,
    lookup: input.source.automationId,
    vaultRoot: input.vault,
  })
  return {
    kind: 'mismatch',
    ...(paused
      ? {
          pausedSource: {
            ...input.source,
            status: 'paused' as const,
            tags: [...paused.tags],
            updatedAt: paused.updatedAt,
          },
        }
      : {}),
  }
}

function resolveRecoveredMemberCandidateTarget(input: {
  declaredRoute: ReturnType<typeof resolveAssistantCronNotificationDeliveryRoute>
  liveRoute: AutomationRoute | null
  target: AssistantCronJob['target']
}): {
  candidateChannel: 'linq' | 'telegram'
  candidateTarget: AssistantCronJob['target']
  liveRoute: AutomationRoute
} | null {
  const candidateChannel =
    normalizeNullableString(input.liveRoute?.channel)?.toLowerCase() ?? null
  const candidateDeliveryTarget = normalizeNullableString(
    input.liveRoute?.deliveryTarget,
  )
  const rejectedTarget = normalizeNullableString(
    input.declaredRoute.bindingDelivery?.target
      ?? input.declaredRoute.deliveryTarget,
  )
  if (
    !input.liveRoute
    || input.liveRoute.threadIsDirect === false
    || candidateDeliveryTarget === null
    || (candidateChannel !== 'telegram' && candidateChannel !== 'linq')
    || (candidateChannel === 'linq' && candidateDeliveryTarget === rejectedTarget)
  ) {
    return null
  }
  const candidateTarget = assistantCronJobSchema.shape.target.parse({
    ...input.target,
    alias: null,
    channel: candidateChannel,
    deliverySource: input.liveRoute.deliverySource,
    deliveryTarget: candidateDeliveryTarget,
    identityId: input.liveRoute.identityId,
    participantId: input.liveRoute.participantId,
    sessionId: null,
    threadId: input.liveRoute.threadId,
    threadIsDirect: true,
  })
  return {
    candidateChannel,
    candidateTarget,
    liveRoute: input.liveRoute,
  }
}

function isPermanentHostedRouteRefusal(error: unknown): boolean {
  const code = readAssistantCronErrorCode(error)
  return code === HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH
    || code === HOSTED_THREAD_ROUTE_EGRESS_UNAUTHORIZED
}

async function tryRecoverRefusedMemberManagedLinqRoute(input: {
  declaredRoute: ReturnType<typeof resolveAssistantCronNotificationDeliveryRoute>
  executionContext: AssistantExecutionContext | null
  liveRoutes: readonly AutomationRoute[]
  signal: AbortSignal
  source: Extract<CanonicalAssistantCronJobRecord, { kind: 'automation' }>
  target: AssistantCronJob['target']
  vault: string
}): Promise<AssistantCronManagedOwnerAuthorization | 'pause'> {
  const verified = await verifyFirstRecoveredMemberCandidateTarget(input)
  if (!verified) {
    return 'pause'
  }
  const { authorizedDelivery, candidate, resolvedTarget, verifiedRoute, verifiedTarget } = verified

  // Manual runs of paused automations must not strip host-pause ownership or
  // mutate a member-paused definition; use the replacement target for this run.
  if (input.source.status !== 'active') {
    return {
      authorizedDelivery,
      automationId: input.source.automationId,
      channel: candidate.candidateChannel,
      kind: 'authorized',
      manualTargetOverride: verifiedTarget,
      ownerScope: 'member',
      target: resolvedTarget,
      threadIsDirect: authorizedDelivery.route.threadIsDirect,
    }
  }

  const cleanedTags = input.source.tags.filter(
    (tag) => tag !== MURPH_MANAGED_AUTOMATION_ROUTE_UNAVAILABLE_TAG,
  )
  const patched = await patchManagedAutomationRouteStateBestEffort({
    expectedUpdatedAt: input.source.updatedAt,
    lookup: input.source.automationId,
    route: verifiedRoute,
    ...(cleanedTags.length !== input.source.tags.length
      ? { tags: cleanedTags }
      : {}),
    vault: input.vault,
  })
  if (!patched) {
    return { kind: 'mismatch' }
  }

  return {
    authorizedDelivery,
    automationId: input.source.automationId,
    channel: candidate.candidateChannel,
    kind: 'authorized',
    ownerScope: 'member',
    recoveredSource: {
      ...input.source,
      route: patched.route,
      tags: [...patched.tags],
      updatedAt: patched.updatedAt,
    },
    target: resolvedTarget,
    threadIsDirect: authorizedDelivery.route.threadIsDirect,
  }
}

function buildVerifiedRecoveredMemberRoute(input: {
  authorizedDelivery: AssistantCronAuthorizedNotificationDelivery
  candidate: NonNullable<ReturnType<typeof resolveRecoveredMemberCandidateTarget>>
  resolvedTarget: string
}): {
  verifiedRoute: AutomationRoute
  verifiedTarget: AssistantCronJob['target']
} {
  if (
    input.candidate.candidateChannel !== 'linq'
    || input.resolvedTarget === input.candidate.liveRoute.deliveryTarget
  ) {
    return {
      verifiedRoute: input.candidate.liveRoute,
      verifiedTarget: input.candidate.candidateTarget,
    }
  }
  const verifiedThreadId = input.authorizedDelivery.conversationThreadId ?? null
  return {
    verifiedRoute: {
      ...input.candidate.liveRoute,
      deliveryTarget: input.resolvedTarget,
      threadId: verifiedThreadId,
      threadIsDirect: true,
    },
    verifiedTarget: assistantCronJobSchema.shape.target.parse({
      ...input.candidate.candidateTarget,
      deliveryTarget: input.resolvedTarget,
      threadId: verifiedThreadId,
      threadIsDirect: true,
    }),
  }
}

async function verifyFirstRecoveredMemberCandidateTarget(input: {
  declaredRoute: ReturnType<typeof resolveAssistantCronNotificationDeliveryRoute>
  executionContext: AssistantExecutionContext | null
  liveRoutes: readonly AutomationRoute[]
  signal: AbortSignal
  target: AssistantCronJob['target']
}): Promise<{
  authorizedDelivery: AssistantCronAuthorizedNotificationDelivery
  candidate: NonNullable<ReturnType<typeof resolveRecoveredMemberCandidateTarget>>
  resolvedTarget: string
  verifiedRoute: AutomationRoute
  verifiedTarget: AssistantCronJob['target']
} | null> {
  const rejectedTarget = normalizeNullableString(
    input.declaredRoute.bindingDelivery?.target
      ?? input.declaredRoute.deliveryTarget,
  )
  for (const liveRoute of input.liveRoutes) {
    const candidate = resolveRecoveredMemberCandidateTarget({
      declaredRoute: input.declaredRoute,
      liveRoute,
      target: input.target,
    })
    if (!candidate) {
      continue
    }
    let authorizedDelivery: AssistantCronAuthorizedNotificationDelivery
    try {
      authorizedDelivery =
        await resolveAssistantCronAuthorizedNotificationDeliveryRoute({
          executionContext: input.executionContext,
          signal: input.signal,
          target: candidate.candidateTarget,
        })
    } catch (error) {
      if (isPermanentHostedRouteRefusal(error)) {
        continue
      }
      // Propagate transient authorization errors so retryable occurrences are
      // not consumed as terminal skips while their delivery window is open.
      throw error
    }
    const resolvedTarget = normalizeNullableString(
      authorizedDelivery.route.bindingDelivery?.target
        ?? authorizedDelivery.route.deliveryTarget,
    )
    if (
      authorizedDelivery.route.threadIsDirect === false
      || resolvedTarget === null
      || (candidate.candidateChannel === 'linq' && resolvedTarget === rejectedTarget)
    ) {
      continue
    }
    const { verifiedRoute, verifiedTarget } = buildVerifiedRecoveredMemberRoute({
      authorizedDelivery,
      candidate,
      resolvedTarget,
    })
    return { authorizedDelivery, candidate, resolvedTarget, verifiedRoute, verifiedTarget }
  }
  return null
}

async function patchManagedAutomationRouteStateBestEffort(input: {
  expectedUpdatedAt: string
  lookup: string
  route?: AutomationRoute
  status?: 'archived' | 'paused'
  tags?: string[]
  vault: string
}) {
  try {
    const result = await patchAutomation({
      expectedUpdatedAt: input.expectedUpdatedAt,
      lookup: input.lookup,
      ...(input.route !== undefined ? { route: input.route } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      vaultRoot: input.vault,
    })
    return result.record
  } catch (error) {
    if (
      isVaultError(error)
      && (error.code === 'VAULT_AUTOMATION_CONFLICT'
        || error.code === 'VAULT_AUTOMATION_MISSING')
    ) {
      return null
    }
    throw error
  }
}

function assistantCronManagedRouteIsAuthenticatedGroup(input: {
  channel: string | null | undefined
  threadIsDirect: boolean | null | undefined
}): boolean {
  const channel = normalizeNullableString(input.channel)?.toLowerCase()
  return input.threadIsDirect === false &&
    (channel === 'linq' || channel === 'telegram')
}

async function assertAssistantCronManagedOwnerStillAuthorized(input: {
  expected: AssistantCronManagedOwnerAuthorization
  executionContext: AssistantExecutionContext | null
  job: ResolvedAssistantCronJob
  signal: AbortSignal
  target: AssistantCronJob['target']
}): Promise<void> {
  if (input.expected.kind === 'unmanaged') {
    return
  }
  const current = await resolveAssistantCronManagedOwnerAuthorization({
    executionContext: input.executionContext,
    job: input.job,
    signal: input.signal,
    target: input.target,
  })
  if (!assistantCronManagedOwnerAuthorizationMatches(input.expected, current)) {
    throw new AssistantCronManagedOwnerInvalidatedError()
  }
}

function assistantCronManagedOwnerAuthorizationMatches(
  expected: AssistantCronManagedOwnerAuthorization,
  current: AssistantCronManagedOwnerAuthorization,
): boolean {
  if (expected.kind !== 'authorized' || current.kind !== 'authorized') {
    return expected.kind === current.kind && expected.kind === 'unmanaged'
  }
  return expected.automationId === current.automationId &&
    expected.ownerScope === current.ownerScope &&
    expected.channel === current.channel &&
    expected.target === current.target &&
    expected.threadIsDirect === current.threadIsDirect &&
    expected.authorizedDelivery.conversationThreadId ===
      current.authorizedDelivery.conversationThreadId
}

async function resolveClaimedNotificationRoute(input: {
  clinicalRoute: Awaited<ReturnType<typeof assertClinicalCronTransport>>
  maintenanceJob: boolean
  managedOwnerAuthorization: Awaited<ReturnType<typeof resolveAssistantCronManagedOwnerAuthorization>>
  target: AssistantCronJob['target']
  executionContext: AssistantExecutionContext | null | undefined
  signal: AbortSignal
}): Promise<AssistantCronAuthorizedNotificationDelivery> {
  if (input.clinicalRoute || input.maintenanceJob) {
    return { conversationThreadId: null, deliveryPosture: input.clinicalRoute?.deliveryPosture ?? null,
      externalThreadRouteAuthority: null, route: resolveAssistantCronNotificationDeliveryRoute(input.target) }
  }
  if (input.managedOwnerAuthorization.kind === 'authorized') return input.managedOwnerAuthorization.authorizedDelivery
  return resolveAssistantCronAuthorizedNotificationDeliveryRoute({ ...input, executionContext: input.executionContext ?? null })
}

async function resolveAssistantCronAuthorizedNotificationDeliveryRoute(input: {
  executionContext: AssistantExecutionContext | null
  signal: AbortSignal
  target: AssistantCronJob['target']
}): Promise<{
  conversationThreadId: string | null
  deliveryPosture: HostedRuntimeLinqDeliveryPosture | null
  externalThreadRouteAuthority:
    AssistantOutboxIntent['externalThreadRouteAuthority']
  route: ReturnType<typeof resolveAssistantCronNotificationDeliveryRoute>
}> {
  const route = resolveAssistantCronNotificationDeliveryRoute(input.target)
  if (assistantCronExecutionDeliveryTargetProfile(input) !== 'hosted') {
    return {
      conversationThreadId: null,
      deliveryPosture: null,
      externalThreadRouteAuthority: null,
      route,
    }
  }

  if (input.target.channel === 'telegram') {
    const target = normalizeNullableString(
      route.deliveryTarget ?? route.bindingDelivery?.target,
    )
    if (!target) {
      throw new VaultCliError(
        'ASSISTANT_CRON_DELIVERY_REQUIRED',
        'Assistant cron jobs must bind one concrete Telegram destination.',
      )
    }
    const resolveScheduledExternalThreadRoute =
      input.executionContext?.hosted?.resolveScheduledExternalThreadRoute
    if (!resolveScheduledExternalThreadRoute) {
      throw new VaultCliError(
        'ASSISTANT_EXTERNAL_THREAD_ROUTE_AUTHORITY_UNAVAILABLE',
        'Hosted scheduled delivery requires live thread route authority before provider work.',
        { retryable: true },
      )
    }
    const { threadIsDirect, ...authority } = await resolveScheduledExternalThreadRoute({
      channel: 'telegram',
      signal: input.signal,
      target,
    })
    if (
      authority.channel !== 'telegram'
      || typeof threadIsDirect !== 'boolean'
      || normalizeNullableString(authority.containerMemberId) === null
      || normalizeNullableString(authority.threadId) !== target
    ) {
      throw new VaultCliError(
        'ASSISTANT_EXTERNAL_THREAD_ROUTE_AUTHORITY_UNAVAILABLE',
        'Hosted scheduled delivery requires exact thread route authority before provider work.',
        { retryable: true },
      )
    }
    return {
      conversationThreadId: null,
      deliveryPosture: null,
      externalThreadRouteAuthority: authority,
      route: { ...route, threadIsDirect },
    }
  }

  if (input.target.channel !== 'linq') {
    return {
      conversationThreadId: null,
      deliveryPosture: null,
      externalThreadRouteAuthority: null,
      route,
    }
  }

  const target = normalizeNullableString(
    route.deliveryTarget ?? route.bindingDelivery?.target,
  )
  const targetKind = route.deliveryTarget || route.bindingDelivery?.kind === 'participant'
    ? 'explicit' as const
    : route.bindingDelivery?.kind === 'thread'
      ? 'thread' as const
      : null
  if (!target || !targetKind) {
    throw new VaultCliError(
      'ASSISTANT_CRON_DELIVERY_REQUIRED',
      'Assistant cron jobs must bind one concrete Linq destination.',
    )
  }

  const resolveScheduledLinqRoute =
    input.executionContext?.hosted?.resolveScheduledLinqRoute
  if (!resolveScheduledLinqRoute) {
    throw new VaultCliError(
      'ASSISTANT_LINQ_AUDIENCE_AUTHORITY_UNAVAILABLE',
      'Hosted Linq delivery requires direct or group authority before provider work.',
      { retryable: true },
    )
  }
  const authority = await resolveScheduledLinqRoute({
    fromPhoneNumber:
      input.target.deliverySource?.kind === 'linq'
        ? input.target.deliverySource.fromPhoneNumber
        : null,
    homeRouteFallbackAllowed: route.threadIsDirect !== false,
    signal: input.signal,
    target,
    targetKind,
  })
  if (authority.deliveryBlockCode) {
    throw new AssistantCronLinqHealthPreflightBlockedError(
      authority.deliveryBlockCode,
    )
  }
  const authorizedTarget = normalizeNullableString(authority.target)
  const conversationThreadId = normalizeNullableString(
    authority.conversationThreadId,
  )
  if (!authorizedTarget || typeof authority.threadIsDirect !== 'boolean') {
    throw new VaultCliError(
      'ASSISTANT_LINQ_AUDIENCE_AUTHORITY_UNAVAILABLE',
      'Hosted Linq delivery requires direct or group authority before provider work.',
      { retryable: true },
    )
  }
  if (authorizedTarget !== target && !conversationThreadId) {
    throw new VaultCliError(
      'ASSISTANT_LINQ_AUDIENCE_AUTHORITY_UNAVAILABLE',
      'Hosted Linq route changes require a matching conversation locator.',
      { retryable: true },
    )
  }

  const bindingDelivery = route.bindingDelivery
    ? {
        kind: route.bindingDelivery.kind === 'participant'
          ? 'thread' as const
          : route.bindingDelivery.kind,
        target: authorizedTarget,
      }
    : null

  return {
    conversationThreadId,
    deliveryPosture: authority.deliveryPosture ?? null,
    externalThreadRouteAuthority: null,
    route: {
      bindingDelivery,
      deliveryTarget: route.deliveryTarget === null ? null : authorizedTarget,
      threadIsDirect: authority.threadIsDirect,
    },
  }
}

/** A gate stopped this run, so it is recorded as skipped rather than failed. */
abstract class AssistantCronGateSkipError extends VaultCliError {
  abstract readonly skipReason: string
}

async function assertClinicalCronTransport(job: AssistantCronJob, context: AssistantExecutionContext | null | undefined, signal: AbortSignal) {
  if (!job.clinicalChange) return
  const resolve = context?.hosted?.resolveScheduledLinqRoute
  if (job.target.channel === 'linq' && job.target.threadIsDirect && job.target.threadId && resolve) {
    const authority = await resolve({
      homeRouteFallbackAllowed: false, idempotencyKey: clinicalChangeDeliveryKey(job.clinicalChange.runId),
      signal, target: job.target.threadId, targetKind: 'thread',
    })
    if (authority.deliveryBlockCode) throw new AssistantCronLinqHealthPreflightBlockedError(authority.deliveryBlockCode)
    if (authority.clinicalReplyAuthorized && authority.threadIsDirect && authority.target === job.target.threadId) return authority
  }
  // Remain closed even with a stale reader that returns an ordinary allowed route.
  throw new AssistantCronLinqHealthPreflightBlockedError(CLINICAL_TEXT_TRANSPORT_BLOCK)
}

class AssistantCronLinqHealthPreflightBlockedError extends AssistantCronGateSkipError {
  readonly skipReason = 'linq_health_preflight'

  constructor(blockCode: HostedRuntimeLinqDeliveryBlockCode) {
    super(
      `ASSISTANT_LINQ_EGRESS_${blockCode.toUpperCase()}`,
      'Scheduled Linq delivery skipped by current outreach or delivery policy.',
    )
  }
}

class AssistantCronForegroundYieldedError extends VaultCliError {
  constructor(jobName: string) {
    super(
      'ASSISTANT_CRON_FOREGROUND_YIELDED',
      `Assistant cron job "${jobName}" yielded to fresh foreground input.`,
    )
  }
}

class AssistantCronCanonicalSourceInvalidatedError extends VaultCliError {
  readonly disposition: Exclude<AssistantCronCanonicalSourceDisposition, 'current'>

  constructor(input: Exclude<AssistantCronCanonicalSourceAuthority, { kind: 'current' }>) {
    super(
      'ASSISTANT_CRON_AUTHORITY_STALE',
      input.reason,
    )
    this.disposition = input.kind
  }
}

/** The device-activity parent was paused, removed, expired or changed mid-turn. */
class AssistantCronDeviceActivityParentInvalidatedError extends AssistantCronGateSkipError {
  readonly skipReason = 'device_activity_authority_stale'

  constructor() {
    super(
      'ASSISTANT_DEVICE_ACTIVITY_AUTHORITY_STALE',
      ASSISTANT_DEVICE_ACTIVITY_AUTHORITY_STALE_ERROR,
    )
  }
}

class AssistantCronLifecycleNotificationInvalidatedError extends AssistantCronGateSkipError {
  readonly skipReason = 'lifecycle_precondition'

  constructor(reason: string) {
    super('ASSISTANT_CRON_LIFECYCLE_AUTHORITY_STALE', reason)
  }
}

function buildAssistantCronOnboardingFollowupReconciliationRequiredError(): VaultCliError {
  return new VaultCliError(
    'ASSISTANT_CRON_ONBOARDING_FOLLOWUP_RECONCILIATION_REQUIRED',
    ASSISTANT_CRON_ONBOARDING_FOLLOWUP_RECONCILIATION_REQUIRED_ERROR,
    { retryable: true },
  )
}

class AssistantCronManagedOwnerInvalidatedError extends AssistantCronGateSkipError {
  readonly skipReason = 'managed_owner_scope_mismatch'

  constructor() {
    super(
      'ASSISTANT_CRON_MANAGED_OWNER_SCOPE_STALE',
      ASSISTANT_CRON_MANAGED_OWNER_SCOPE_MISMATCH_ERROR,
    )
  }
}

function buildAssistantCronForegroundYieldedError(
  jobName: string,
): AssistantCronForegroundYieldedError {
  return new AssistantCronForegroundYieldedError(jobName)
}

function assertAssistantCronForegroundNotYielded(input: {
  jobName: string
  shouldYield: (() => boolean) | null
}): void {
  if (input.shouldYield?.() === true) {
    throw buildAssistantCronForegroundYieldedError(input.jobName)
  }
}

async function preemptAssistantCronNotificationCommitForForeground(input: {
  allowTerminalNoDelivery: boolean
  deliveryOutcome: AssistantDeliveryOutcome | null
  foregroundPreemption: ReturnType<typeof createAssistantCronForegroundPreemption>
  jobName: string
  shouldYield: (() => boolean) | null
  vault: string
}): Promise<void> {
  const foregroundYielded =
    input.foregroundPreemption.wasForegroundYielded()
    || input.shouldYield?.() === true
  if (!foregroundYielded) {
    return
  }

  if (input.allowTerminalNoDelivery) {
    return
  }

  const deliveryOutcome = input.deliveryOutcome
  if (deliveryOutcome?.kind === 'sent') {
    return
  }

  if (deliveryOutcome?.kind === 'queued') {
    // A multi-bubble message counts as sent once its first bubble is past
    // pending; otherwise every bubble is abandoned with it.
    const intentIds = deliveryOutcome.bubbleIntentIds ?? [deliveryOutcome.intentId]
    for (const [index, intentId] of intentIds.entries()) {
      const abandonedIntent = await markAssistantOutboxIntentMirrorTerminalById({
        error: buildAssistantCronForegroundYieldedError(input.jobName),
        intentId,
        onlyCurrentStatuses: ['pending', 'retryable', 'awaiting_approval'],
        status: 'abandoned',
        vault: input.vault,
      })
      if (
        index === 0 &&
        abandonedIntent !== null &&
        abandonedIntent.status !== 'abandoned'
      ) {
        return
      }
    }
  }

  throw buildAssistantCronForegroundYieldedError(input.jobName)
}

function createAssistantCronForegroundPreemption(input: {
  jobName: string
  parentSignal?: AbortSignal
  shouldYield: (() => boolean) | null
}): {
  dispose: () => void
  signal?: AbortSignal
  wasForegroundYielded: () => boolean
} {
  if (!input.shouldYield) {
    return {
      dispose: () => {},
      signal: input.parentSignal,
      wasForegroundYielded: () => false,
    }
  }

  const controller = new AbortController()
  let foregroundYielded = false
  let disposed = false
  let interval: ReturnType<typeof setInterval> | null = null

  const abortForForeground = (): void => {
    if (disposed || controller.signal.aborted) {
      return
    }

    foregroundYielded = true
    controller.abort(buildAssistantCronForegroundYieldedError(input.jobName))
  }
  const checkForeground = (): void => {
    if (input.shouldYield?.() === true) {
      abortForForeground()
    }
  }
  const abortFromParent = (): void => {
    if (disposed || controller.signal.aborted) {
      return
    }

    controller.abort(input.parentSignal?.reason)
  }

  if (input.parentSignal?.aborted) {
    abortFromParent()
  } else {
    input.parentSignal?.addEventListener('abort', abortFromParent, { once: true })
  }

  checkForeground()
  interval = setInterval(checkForeground, 50)
  interval.unref?.()

  return {
    dispose: () => {
      disposed = true
      if (interval) {
        clearInterval(interval)
      }
      input.parentSignal?.removeEventListener('abort', abortFromParent)
    },
    signal: controller.signal,
    wasForegroundYielded: () => foregroundYielded,
  }
}

function computeAssistantCronForegroundYieldRetryAt(finishedAt: string): string {
  return new Date(Date.parse(finishedAt) + 10_000).toISOString()
}

function cryptoRandomRunId(): string {
  return `cronrun_${randomUUID().replace(/-/gu, '')}`
}

function resolveNextDueAssistantCronCandidate(input: {
  canonicalRecords: readonly CanonicalAssistantCronJobRecord[]
  localStore: AssistantCronStore
  nowIso: string
  runtimeScopeInput: AssistantCronRunnableProjectionInput
  runtimeStore: AssistantCronCanonicalRuntimeStore
}): DueAssistantCronCandidate | null {
  const projection = buildRunnableAssistantCronJobProjection({
    canonicalRecords: input.canonicalRecords,
    localStore: input.localStore,
    now: new Date(input.nowIso),
    runtimeScopeInput: input.runtimeScopeInput,
    runtimeStore: input.runtimeStore,
  })
  const candidate = projection.jobs.find((job) =>
    isAssistantCronJobDue(job, input.nowIso)
  )
  if (!candidate) {
    return null
  }

  const localJob =
    input.localStore.jobs.find((job) => job.jobId === candidate.jobId) ?? undefined
  if (localJob) {
    return {
      job: candidate,
      localJob,
    }
  }

  const canonicalEntry = projection.canonicalEntries.find(
    (entry) => resolveCanonicalAssistantCronJobId(entry.source) === candidate.jobId,
  )
  return {
    job: candidate,
    ...(canonicalEntry ? { canonicalEntry } : {}),
  }
}

// Background maintenance is hosted-only; everything else runs anywhere.
function canonicalAssistantCronSourceCanRunInRuntime(input: {
  hostedRuntimeProcess: boolean
  source: CanonicalAssistantCronJobRecord
}): boolean {
  return !canonicalAssistantCronSourceIsBackgroundMaintenance(input.source) ||
    input.hostedRuntimeProcess
}

export function canonicalAssistantCronSourceIsBackgroundMaintenance(
  source: CanonicalAssistantCronJobRecord,
): boolean {
  return source.kind === 'automation' &&
    resolveMurphManagedMaintenancePolicy(source.automationId) !== null
}

function resolveAssistantCronRuntimeScope(
  input: AssistantCronRuntimeScopeInput,
): boolean {
  return input.executionContext?.hosted != null ||
    isHostedRuntimeProcessEnv(input.turnEnvironment?.env ?? {}) ||
    isHostedRuntimeProcessEnv(process.env)
}

function cryptoRandomCronClaimId(): string {
  return `cronclaim_${randomUUID().replace(/-/gu, '')}`
}

function canonicalRuntimeClaimMatches(
  claimed: AssistantCronCanonicalRuntimeRecord,
  current: AssistantCronCanonicalRuntimeRecord,
): boolean {
  return claimed.state.runningClaimId !== null &&
    claimed.state.runningClaimId === current.state.runningClaimId
}

async function assertCanonicalRuntimeClaimCurrent(input: {
  job: Extract<ResolvedAssistantCronJob, { kind: 'canonical' }>
  paths: AssistantStatePaths
}): Promise<void> {
  const runtimeStore = await readAssistantCronCanonicalRuntimeStore(input.paths)
  const currentRuntimeState =
    findAssistantCronCanonicalRuntimeRecord(
      runtimeStore,
      resolveCanonicalAssistantCronJobId(input.job.source),
    ) ?? input.job.runtimeState

  if (!canonicalRuntimeClaimMatches(input.job.runtimeState, currentRuntimeState)) {
    throw new VaultCliError(
      'ASSISTANT_CRON_CLAIM_LOST',
      `Assistant cron job "${input.job.job.name}" was reclaimed before it started.`,
    )
  }
}

function createAssistantCronBackgroundMaintenanceCancellation(input: {
  job: ResolvedAssistantCronJob
  signal: AbortSignal | null
  shouldYieldBackgroundMaintenance?: (() => boolean) | null
}): {
  dispose(): void
  shouldYield(): boolean
  yieldRequested(): boolean
  signal: AbortSignal
} {
  if (!assistantCronJobIsPreemptibleBackgroundMaintenance(input.job)) {
    return {
      dispose() {},
      shouldYield: () => false,
      yieldRequested: () => false,
      signal: input.signal ?? new AbortController().signal,
    }
  }

  const controller = new AbortController()
  let yielded = false
  const abortForYield = () => {
    yielded = true
    if (!controller.signal.aborted) {
      controller.abort(createAssistantCronBackgroundMaintenanceYieldError())
    }
  }
  const abortForParent = () => {
    if (!controller.signal.aborted) {
      controller.abort(input.signal?.reason)
    }
  }
  const checkYield = () => {
    if (input.shouldYieldBackgroundMaintenance?.() === true) {
      abortForYield()
    }
  }

  if (input.signal?.aborted) {
    abortForParent()
  } else {
    input.signal?.addEventListener('abort', abortForParent, { once: true })
  }

  checkYield()
  const timer =
    input.shouldYieldBackgroundMaintenance &&
    !controller.signal.aborted
      ? setInterval(checkYield, ASSISTANT_CRON_BACKGROUND_MAINTENANCE_YIELD_POLL_MS)
      : null
  if (timer && typeof timer.unref === 'function') {
    timer.unref()
  }

  return {
    dispose() {
      if (timer) {
        clearInterval(timer)
      }
      input.signal?.removeEventListener('abort', abortForParent)
    },
    shouldYield() {
      if (yielded) {
        return true
      }
      if (input.shouldYieldBackgroundMaintenance?.() === true) {
        abortForYield()
        return true
      }
      return false
    },
    yieldRequested() {
      return yielded
    },
    signal: controller.signal,
  }
}

function assistantNotificationErrorHasNonReplayableProviderWork(
  error: unknown,
): boolean {
  if (!(error instanceof Error)) {
    return false
  }

  const details = Reflect.get(error, 'details')
  if (typeof details !== 'object' || details === null || Array.isArray(details)) {
    return false
  }

  return Reflect.get(details, 'assistantNotificationProviderNonReplayableWork') === true
}

function resolveAssistantCronBackgroundMaintenancePolicy(
  job: ResolvedAssistantCronJob,
): MurphManagedMaintenancePolicy | null {
  return job.kind === 'canonical' && job.source.kind === 'automation'
    ? resolveMurphManagedMaintenancePolicy(job.source.automationId)
    : null
}

function assistantCronJobIsPreemptibleBackgroundMaintenance(
  job: ResolvedAssistantCronJob,
): boolean {
  return job.kind === 'canonical' &&
    canonicalAssistantCronSourceIsBackgroundMaintenance(job.source)
}

function createAssistantCronBackgroundMaintenanceYieldError(): VaultCliError {
  return new VaultCliError(
    ASSISTANT_CRON_BACKGROUND_MAINTENANCE_YIELDED_CODE,
    'Assistant cron background maintenance yielded to foreground input.',
  )
}

async function releaseClaimedAssistantCronJobAfterBackgroundMaintenanceYield(input: {
  job: ResolvedAssistantCronJob
  paths: AssistantStatePaths
}): Promise<void> {
  if (input.job.kind !== 'canonical') {
    return
  }
  const job = input.job

  await withAssistantCronWriteLock(input.paths, async () => {
    const runtimeStore = await readAssistantCronCanonicalRuntimeStore(input.paths, {
      reclaimStaleRunningClaims: false,
    })
    const currentRuntimeState =
      findAssistantCronCanonicalRuntimeRecord(
        runtimeStore,
        resolveCanonicalAssistantCronJobId(job.source),
      ) ?? job.runtimeState

    if (!canonicalRuntimeClaimMatches(job.runtimeState, currentRuntimeState)) {
      return
    }

    const now = new Date().toISOString()
    upsertAssistantCronCanonicalRuntimeRecord(runtimeStore, {
      ...currentRuntimeState,
      updatedAt: now,
      state: {
        ...currentRuntimeState.state,
        runningAt: null,
        runningClaimId: null,
        runningPid: null,
        retryAfterAt: computeAssistantCronBackgroundMaintenanceYieldRetryAt(now),
      },
    })
    await writeAssistantCronCanonicalRuntimeStore(input.paths, runtimeStore)
  })
}

async function prepareCronJournal(input: {
  automationId: string; skipReason: string | null; executionContext: AssistantExecutionContext | null | undefined;
  channel: AssistantCronJob['target']['channel']; vault: string; occurrenceAt: string; signal: AbortSignal;
}): Promise<PreparedJournalContext | null> {
  if (input.skipReason !== null || input.automationId !== MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID) return null
  const prepared = await prepareJournalConnectedContext({
    vaultRoot: input.vault, connectedApps: input.executionContext?.hosted?.connectedApps,
    now: new Date(input.occurrenceAt), signal: input.signal,
  })
  recordAssistantRuntimeIssueInputsBestEffort({ issues: prepared.issues, vault: input.vault,
    policy: resolveAssistantDiagnosticsPolicy({ channel: input.channel, executionContext: input.executionContext }) })
  return prepared
}

function withPreparedJournal(context: AssistantExecutionContext | null, preparedJournal: PreparedJournalContext | null): AssistantExecutionContext | null {
  if (!preparedJournal || !context?.hosted) return context
  return { ...context, hosted: { ...context.hosted, connectedApps: null, preparedJournal } }
}
