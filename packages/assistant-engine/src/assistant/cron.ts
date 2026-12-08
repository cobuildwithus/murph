import {
  type AssistantCronJob,
  type AssistantCronPreset,
  type AssistantCronRunRecord,
  type AssistantCronTargetSnapshot,
  type AssistantCronTrigger,
} from '@murphai/operator-config/assistant-cli-contracts'
import { VaultCliError } from '@murphai/operator-config/vault-cli-errors'
import { withAssistantCronWriteLock } from './cron/locking.ts'
import { buildAssistantCronSchedule, computeAssistantCronNextRunAt } from './cron/schedule.ts'
import {
  getAssistantCronPresetDefinition,
  listAssistantCronPresets as listBuiltinAssistantCronPresets,
  type AssistantCronPresetDefinition,
} from './cron/presets.ts'
import {
  ensureAssistantCronState,
  isAssistantCronJobDue,
  normalizeRequiredAssistantCronText,
  readAssistantCronRuns,
  readAssistantCronStore,
  resolveAssistantCronRunLookupId,
  sortAssistantCronJobs,
  type AssistantCronTargetInput,
} from './cron/store.ts'
import {
  computeAssistantCronCanonicalRunningRecoveryAt,
  readAssistantCronCanonicalRuntimeStore,
} from './cron/runtime-state.ts'
import {
  buildVisibleLocalAssistantCronStore,
  findCanonicalAssistantCronRecordInList,
  isIdleWakeSuppressibleRecurringManagedAutomation,
  listCanonicalAssistantCronRecords,
  projectCanonicalAssistantCronJob,
  readCanonicalAssistantCronAutomationByRelativePath,
  resolveAssistantCronResolvedSchedule,
  resolveCanonicalAssistantCronNextDeliverableOccurrenceProjection,
  resolveCanonicalAssistantCronJobId,
  resolveCanonicalRuntimeState,
  type ResolvedAssistantCronJob,
} from './cron/canonical-jobs.ts'
import type {
  AssistantCronOccurrenceUnverifiedReason,
} from './cron/timing-verification.js'
import {
  assertAssistantCronJobRunnableInRuntime,
  buildRunnableAssistantCronJobProjection,
  claimNextDueAssistantCronJob,
  claimResolvedAssistantCronJob,
  computeAssistantCronBackgroundMaintenanceYieldRetryAt,
  executeClaimedAssistantCronJob,
  isAssistantCronBackgroundMaintenanceYieldError,
  type AssistantCronRunnableProjectionInput,
  type RunnableAssistantCronCanonicalEntry,
} from './cron/execution.ts'
import {
  earliestAssistantAutomationWakeAt,
  type AssistantRunEvent,
} from './automation/shared.ts'
import {
  sanitizeAssistantAutomationFailureText,
} from './automation/failure-observability.ts'
import type { AssistantTurnEnvironment } from './service-contracts.ts'
import type { AssistantProviderTraceEvent } from './provider-traces.ts'
import { resolveAssistantStatePaths } from './store/paths.ts'
import type { AssistantOutboxDispatchMode } from './outbox.ts'
import type { AssistantExecutionContext } from './execution-context.ts'
import {
  addAssistantCronJob,
  installAssistantCronPreset,
  upsertAssistantCronAutomation,
  type AddAssistantCronJobInput,
  type InstallAssistantCronPresetInput,
  type InstallAssistantCronPresetResult,
  type UpsertAssistantCronAutomationInput,
} from './cron/authoring.ts'
import {
  assertResolvedAssistantCronJobNotRunning,
  buildAssistantCronTargetMutationPreview,
  projectResolvedCanonicalAssistantCronJob,
  removeResolvedCanonicalAssistantCronSource,
  removeResolvedLocalAssistantCronJob,
  resolveAssistantCronJobForMutation,
  setResolvedCanonicalAssistantCronSourceEnabled,
  setResolvedLocalAssistantCronJobEnabled,
  setResolvedLocalAssistantCronJobTarget,
  tryResolveLocalAssistantCronJob,
  updateResolvedCanonicalAssistantCronAutomationTarget,
  writeResolvedCanonicalAssistantCronRuntimeState,
} from './cron/mutations.ts'
import {
  buildAssistantCronTargetSnapshot,
  resolveAssistantCronTargetDefaults,
  type AssistantCronDeliveryRouteValidationProfile,
  validateAssistantCronDeliveryTarget,
} from './cron/targets.ts'
import {
  fingerprintAssistantCronDelivery,
  reconcileAssistantCronDeliveryIntent,
  repairPendingAssistantCronDeliveries,
} from './cron/delivery-reconciliation.ts'
import {
  isRecognizedMurphOnboardingFollowupAutomation,
  MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
} from './managed-automations.ts'
import { canSkipManagedAutomaticMealCloseout } from './automatic-meal-closeout-eligibility.ts'
import { evaluateManagedMaintenanceConsolidationEligibility } from './maintenance-consolidation-eligibility.ts'

export { getAssistantCronAutomationInspection } from './cron/inspection.js'
export type { AssistantAutomationExecutionInspection } from './cron/inspection.js'
export type { AssistantCronTargetSnapshot } from '@murphai/operator-config/assistant-cli-contracts'
export {
  reconcileAssistantCronDeliveryIntent,
  repairPendingAssistantCronDeliveries,
}
export { listAssistantCronPendingDeliveryIntentIds } from './cron/delivery-reconciliation.ts'
export {
  resolveAssistantCronDefaultTimeZone,
  resolveAssistantCronDefaultTimeZoneProjection,
  resolveAssistantCronVaultTimeZone,
  widenAssistantCronActiveUntilForFinalOccurrence,
} from './cron/canonical-jobs.ts'
export { addAssistantCronJob, installAssistantCronPreset, upsertAssistantCronAutomation }
export type {
  AddAssistantCronJobInput,
  InstallAssistantCronPresetInput,
  InstallAssistantCronPresetResult,
  UpsertAssistantCronAutomationInput,
}

export interface AssistantCronStatusSnapshot {
  dueJobs: number
  enabledJobs: number
  nextRunAt: string | null
  runningJobs: number
  totalJobs: number
}

export interface AssistantCronStatusOptions
  extends AssistantCronRunnableProjectionInput {}

export interface AssistantCronRunExecutionResult {
  job: AssistantCronJob
  removedAfterRun: boolean
  run: AssistantCronRunRecord
  runErrorCode: string | null
}

export interface AssistantCronTargetMutationResult {
  afterTarget: AssistantCronTargetSnapshot
  beforeTarget: AssistantCronTargetSnapshot
  changed: boolean
  continuityReset: boolean
  dryRun: boolean
  job: AssistantCronJob
}

export interface AssistantCronProcessDueResult {
  failed: number
  processed: number
  succeeded: number
}

export interface RunAssistantCronJobInput {
  executionContext?: AssistantExecutionContext | null
  job: string
  signal?: AbortSignal
  trigger?: AssistantCronTrigger
  turnEnvironment?: AssistantTurnEnvironment | null
  vault: string
}

export interface ProcessDueAssistantCronJobsInput {
  deliveryDispatchMode?: AssistantOutboxDispatchMode
  executionContext?: AssistantExecutionContext | null
  limit?: number
  onEvent?: (event: AssistantRunEvent) => void
  onTraceEvent?: (event: AssistantProviderTraceEvent) => void
  shouldYield?: (() => boolean) | null
  signal?: AbortSignal
  shouldYieldBackgroundMaintenance?: (() => boolean) | null
  turnEnvironment?: AssistantTurnEnvironment | null
  vault: string
}

export interface SetAssistantCronJobTargetInput extends AssistantCronTargetInput {
  dryRun?: boolean
  job: string
  now?: Date
  resetContinuity?: boolean
  vault: string
}

export function listAssistantCronPresets(): AssistantCronPreset[] {
  return listBuiltinAssistantCronPresets()
}

export function getAssistantCronPreset(
  presetId: string,
): AssistantCronPresetDefinition {
  return getAssistantCronPresetDefinition(presetId)
}

async function projectResolvedAssistantCronJob(
  vault: string,
  lookup: string,
): Promise<ResolvedAssistantCronJob> {
  const paths = resolveAssistantStatePaths(vault)
  const [localStore, canonicalRecords, runtimeStore] = await Promise.all([
    readAssistantCronStore(paths),
    listCanonicalAssistantCronRecords(vault, ['active', 'paused']),
    readAssistantCronCanonicalRuntimeStore(paths),
  ])
  const visibleLocalStore = buildVisibleLocalAssistantCronStore(localStore)
  const localJob = tryResolveLocalAssistantCronJob(visibleLocalStore, lookup)
  if (localJob) {
    return {
      kind: 'local',
      job: localJob,
    }
  }

  const source = findCanonicalAssistantCronRecordInList(canonicalRecords, lookup)
  if (!source) {
    throw new VaultCliError(
      'ASSISTANT_CRON_JOB_NOT_FOUND',
      `Assistant cron job "${normalizeRequiredAssistantCronText(lookup, 'job')}" was not found.`,
    )
  }

  const runtimeState = resolveCanonicalRuntimeState(source, runtimeStore)

  return {
    kind: 'canonical',
    source,
    runtimeState,
    job: projectCanonicalAssistantCronJob({
      source,
      runtimeState,
    }),
  }
}

export async function listAssistantCronJobs(
  vault: string,
): Promise<AssistantCronJob[]> {
  const paths = resolveAssistantStatePaths(vault)
  const [localStore, canonicalRecords, runtimeStore] = await Promise.all([
    readAssistantCronStore(paths),
    listCanonicalAssistantCronRecords(vault),
    readAssistantCronCanonicalRuntimeStore(paths),
  ])
  return sortAssistantCronJobs([
    ...buildVisibleLocalAssistantCronStore(localStore).jobs,
    ...canonicalRecords.map((source) =>
      projectCanonicalAssistantCronJob({
        source,
        runtimeState: resolveCanonicalRuntimeState(source, runtimeStore),
      }),
    ),
  ])
}

export async function getAssistantCronJob(
  vault: string,
  job: string,
): Promise<AssistantCronJob> {
  return (await projectResolvedAssistantCronJob(vault, job)).job
}

export async function getAssistantCronAutomationTimingProjection(
  vault: string,
  relativePath: string,
  defaultTimeZone: string,
): Promise<{
  job: AssistantCronJob
  nextOccurrenceAt: string | null
  occurrenceUnverifiedReason: AssistantCronOccurrenceUnverifiedReason | null
  occurrenceVerified: boolean
}> {
  const paths = resolveAssistantStatePaths(vault)
  const [source, runtimeStore] = await Promise.all([
    readCanonicalAssistantCronAutomationByRelativePath({
      defaultTimeZone,
      relativePath,
      vault,
    }),
    readAssistantCronCanonicalRuntimeStore(paths),
  ])
  const runtimeState = resolveCanonicalRuntimeState(source, runtimeStore)
  const occurrenceProjection =
    resolveCanonicalAssistantCronNextDeliverableOccurrenceProjection(
      source,
      runtimeState,
      new Date(),
    )
  return {
    job: projectCanonicalAssistantCronJob({ source, runtimeState }),
    nextOccurrenceAt: occurrenceProjection.nextOccurrenceAt,
    occurrenceUnverifiedReason: occurrenceProjection.unverifiedReason,
    occurrenceVerified: occurrenceProjection.verified,
  }
}

export async function getAssistantCronJobTarget(
  vault: string,
  job: string,
): Promise<AssistantCronTargetSnapshot> {
  const cronJob = await getAssistantCronJob(vault, job)
  return buildAssistantCronTargetSnapshot(cronJob)
}

export async function removeAssistantCronJob(
  vault: string,
  job: string,
): Promise<AssistantCronJob> {
  const paths = resolveAssistantStatePaths(vault)
  await ensureAssistantCronState(paths)

  return withAssistantCronWriteLock(paths, async () => {
    const resolved = await resolveAssistantCronJobForMutation({
      job,
      paths,
      vault,
    })

    if (resolved.kind === 'local') {
      return removeResolvedLocalAssistantCronJob(resolved)
    }

    await removeResolvedCanonicalAssistantCronSource(resolved)
    return resolved.job
  })
}

export async function setAssistantCronJobEnabled(
  vault: string,
  job: string,
  enabled: boolean,
): Promise<AssistantCronJob> {
  const paths = resolveAssistantStatePaths(vault)
  await ensureAssistantCronState(paths)

  return withAssistantCronWriteLock(paths, async () => {
    const resolved = await resolveAssistantCronJobForMutation({
      job,
      localVisibility: 'raw',
      paths,
      vault,
    })
    if (resolved.job.state.pendingDeliveryIntentId) {
      throw new VaultCliError(
        'ASSISTANT_CRON_DELIVERY_PENDING',
        `Assistant cron job "${resolved.job.name}" is waiting for outbound delivery confirmation.`,
      )
    }
    const now = new Date()

    if (resolved.kind === 'local') {
      return setResolvedLocalAssistantCronJobEnabled({
        enabled,
        now,
        resolved,
      })
    }

    const { source, runtimeState } = await setResolvedCanonicalAssistantCronSourceEnabled({
      enabled,
      now,
      resolved,
    })
    await writeResolvedCanonicalAssistantCronRuntimeState({
      resolved,
      runtimeState,
    })

    return projectResolvedCanonicalAssistantCronJob({
      resolved,
      runtimeState,
      source,
    })
  })
}

export async function setAssistantCronJobTarget(
  input: SetAssistantCronJobTargetInput,
): Promise<AssistantCronTargetMutationResult> {
  const resolvedInput = await resolveAssistantCronTargetDefaults(input)
  const paths = resolveAssistantStatePaths(input.vault)
  await ensureAssistantCronState(paths)
  const nextTarget = validateAssistantCronDeliveryTarget(resolvedInput)

  return withAssistantCronWriteLock(paths, async () => {
    const resolved = await resolveAssistantCronJobForMutation({
      job: resolvedInput.job,
      localVisibility: 'raw',
      paths,
      vault: resolvedInput.vault,
    })
    const currentContinuity =
      resolved.kind === 'local'
        ? {
            alias: resolved.job.target.alias,
            sessionId: resolved.job.target.sessionId,
          }
        : resolved.source.kind === 'automation'
          ? {
              alias: resolved.runtimeState.alias,
              sessionId: resolved.runtimeState.sessionId,
            }
          : null

    if (resolved.kind === 'canonical' && resolved.source.kind !== 'automation') {
      throw new VaultCliError(
        'ASSISTANT_CRON_DELIVERY_REQUIRED',
        `Canonical auto-log job "${resolved.job.name}" does not support assistant delivery targeting.`,
      )
    }

    assertResolvedAssistantCronJobNotRunning(resolved)
    const preview = buildAssistantCronTargetMutationPreview({
      continuityAlias: currentContinuity?.alias ?? null,
      continuitySessionId: currentContinuity?.sessionId ?? null,
      job: resolved.job,
      nextTarget,
      resetContinuity: resolvedInput.resetContinuity,
    })

    if (resolvedInput.dryRun) {
      return {
        job: resolved.job,
        beforeTarget: preview.beforeTarget,
        afterTarget: preview.afterTarget,
        changed: preview.changed,
        continuityReset: preview.continuityReset,
        dryRun: true,
      }
    }

    if (!preview.changed && !preview.continuityReset) {
      return {
        job: resolved.job,
        beforeTarget: preview.beforeTarget,
        afterTarget: preview.afterTarget,
        changed: false,
        continuityReset: false,
        dryRun: false,
      }
    }

    const now = (resolvedInput.now ?? new Date()).toISOString()
    if (resolved.kind === 'local') {
      const updated = await setResolvedLocalAssistantCronJobTarget({
        now,
        target: preview.afterTarget.target,
        resolved,
      })

      return {
        job: updated,
        beforeTarget: preview.beforeTarget,
        afterTarget: buildAssistantCronTargetSnapshot(updated),
        changed: preview.changed,
        continuityReset: preview.continuityReset,
        dryRun: false,
      }
    }

    const { source, runtimeState } = await updateResolvedCanonicalAssistantCronAutomationTarget({
      now,
      resolved,
      target: preview.afterTarget.target,
    })
    await writeResolvedCanonicalAssistantCronRuntimeState({
      resolved,
      runtimeState,
    })
    const updatedJob = projectResolvedCanonicalAssistantCronJob({
      resolved,
      runtimeState,
      source,
    })

    return {
      job: updatedJob,
      beforeTarget: preview.beforeTarget,
      afterTarget: buildAssistantCronTargetSnapshot(updatedJob),
      changed: preview.changed,
      continuityReset: preview.continuityReset,
      dryRun: false,
    }
  })
}

export async function getAssistantCronStatus(
  vault: string,
  options: AssistantCronStatusOptions = {},
): Promise<AssistantCronStatusSnapshot> {
  const paths = resolveAssistantStatePaths(vault)
  const [localStore, canonicalRecords, runtimeStore] = await Promise.all([
    readAssistantCronStore(paths),
    listCanonicalAssistantCronRecords(vault),
    readAssistantCronCanonicalRuntimeStore(paths),
  ])
  const nowDate = new Date()
  const now = nowDate.toISOString()
  const projection = buildRunnableAssistantCronJobProjection({
    canonicalRecords,
    localStore,
    now: nowDate,
    runtimeScopeInput: options,
    runtimeStore,
  })
  const canonicalJobs = projection.jobs
  const enabledJobs = canonicalJobs.filter((job) => job.enabled)
  const [canonicalWakes, deferredMaintenanceWakes] = await Promise.all([
    Promise.all(
      projection.canonicalEntries.map(async (entry) => ({
        entry,
        nextWakeAt: await resolveAssistantCronCanonicalWakeProjection({
          entry,
          now: nowDate,
          paths,
          vault,
        }),
      })),
    ),
    Promise.all(
      projection.yieldDeferredBackgroundMaintenanceEntries.map(async (entry) => ({
        entry,
        nextWakeAt: await resolveAssistantCronCanonicalWakeProjection({
          entry,
          now: nowDate,
          paths,
          vault,
        }),
      })),
    ),
  ])
  const localDueJobs = projection.visibleLocalStore.jobs.filter(
    (job) => job.enabled && isAssistantCronJobDue(job, now),
  ).length
  const canonicalDueJobs = canonicalWakes.filter(
    ({ entry, nextWakeAt }) =>
      entry.job.enabled &&
      entry.runtimeState.state.runningAt === null &&
      entry.job.state.pendingDeliveryIntentId == null &&
      nextWakeAt !== null &&
      Date.parse(nextWakeAt) <= nowDate.getTime(),
  ).length
  const dueJobs = localDueJobs + canonicalDueJobs
  const runningJobs = canonicalJobs.filter((job) => job.state.runningAt !== null).length
  // A canonical running claim keeps its historical occurrence as nextRunAt so
  // execution can resume that exact occurrence after reclamation. Status owns
  // the external wake projection, though, and must replace that past timestamp
  // with the first instant at which the strict stale-claim rule can reclaim it.
  const visibleNextRunAt = earliestAssistantAutomationWakeAt(
    ...projection.visibleLocalStore.jobs
      .filter((job) => job.enabled)
      .map((job) => job.state.nextRunAt),
    ...canonicalWakes.map(({ nextWakeAt }) => nextWakeAt),
  )
  // Background maintenance hidden by active foreground yield still needs a
  // wake when eligible: preserve future occurrences and persisted retry times,
  // and give a due but never-claimed occurrence the same short catch-up deferral.
  const backgroundMaintenanceRetryWakeAt = earliestAssistantAutomationWakeAt(
    ...deferredMaintenanceWakes.map(({ entry, nextWakeAt }) => {
      if (entry.runtimeState.state.runningAt !== null) {
        return computeAssistantCronCanonicalRunningRecoveryAt(
          entry.runtimeState.state.runningAt,
        )
      }
      if (entry.runtimeState.state.retryAfterAt !== null) {
        return entry.job.state.nextRunAt
      }
      if (nextWakeAt === null) {
        return null
      }
      return Date.parse(nextWakeAt) <= nowDate.getTime()
        ? computeAssistantCronBackgroundMaintenanceYieldRetryAt(now)
        : nextWakeAt
    }),
  )
  const nextRunAt = earliestAssistantAutomationWakeAt(
    visibleNextRunAt,
    backgroundMaintenanceRetryWakeAt,
  )

  return {
    totalJobs: canonicalJobs.length,
    enabledJobs: enabledJobs.length,
    dueJobs,
    runningJobs,
    nextRunAt,
  }
}

async function resolveAssistantCronCanonicalWakeProjection(input: {
  entry: RunnableAssistantCronCanonicalEntry
  now: Date
  paths: ReturnType<typeof resolveAssistantStatePaths>
  vault: string
}): Promise<string | null> {
  const { entry } = input
  if (!entry.job.enabled) {
    return null
  }
  if (entry.runtimeState.state.runningAt !== null) {
    return computeAssistantCronCanonicalRunningRecoveryAt(
      entry.runtimeState.state.runningAt,
    )
  }
  const baseNextRunAt = entry.job.state.nextRunAt
  if (
    baseNextRunAt === null ||
    entry.runtimeState.state.pendingOccurrenceAt !== null ||
    entry.runtimeState.state.retryAfterAt !== null ||
    entry.runtimeState.state.pendingDeliveryIntentId != null ||
    !isIdleWakeSuppressibleRecurringManagedAutomation(entry.source)
  ) {
    return baseNextRunAt
  }

  if (entry.source.automationId === MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID) {
    try {
      const skippable = await canSkipManagedAutomaticMealCloseout({
        automationId: entry.source.automationId,
        // Wake projection is best-effort and may run under status publication while
        // another task holds the canonical write lock; reentrant owners still pass
        // immediately, while foreign owners fail fast instead of AB-BA deadlocking.
        lockTimeoutMs: 0,
        occurrenceAt: baseNextRunAt,
        timeZone: null,
        vaultRoot: input.vault,
      })
      return skippable ? null : baseNextRunAt
    } catch {
      return baseNextRunAt
    }
  }

  try {
    const eligibility = await evaluateManagedMaintenanceConsolidationEligibility({
      automationId: entry.source.automationId,
      now: input.now,
      occurrenceAt: baseNextRunAt,
      paths: input.paths,
      vaultRoot: input.vault,
    })
    const resolvedSchedule = resolveAssistantCronResolvedSchedule({
      schedule: entry.source.schedule,
      timeZone: entry.source.timeZone,
    })
    if (eligibility.kind === 'run') {
      if (eligibility.eligibleSinceAt === null) {
        return baseNextRunAt
      }
      const eligibleSinceMs = Date.parse(eligibility.eligibleSinceAt)
      if (!Number.isFinite(eligibleSinceMs)) {
        return baseNextRunAt
      }
      const eligibleWakeAt = computeAssistantCronNextRunAt(
        resolvedSchedule,
        new Date(eligibleSinceMs - 1),
      )
      return eligibleWakeAt !== null && Date.parse(eligibleWakeAt) > Date.parse(baseNextRunAt)
        ? eligibleWakeAt
        : baseNextRunAt
    }
    if (eligibility.wakeAfterAt === null) {
      return null
    }
    const wakeAfterMs = Date.parse(eligibility.wakeAfterAt)
    if (!Number.isFinite(wakeAfterMs)) {
      return baseNextRunAt
    }
    return computeAssistantCronNextRunAt(resolvedSchedule, new Date(wakeAfterMs - 1))
  } catch {
    return baseNextRunAt
  }
}

export async function listAssistantCronRuns(input: {
  job: string
  limit?: number
  vault: string
}): Promise<{
  jobId: string
  runs: AssistantCronRunRecord[]
}> {
  const paths = resolveAssistantStatePaths(input.vault)
  await ensureAssistantCronState(paths)
  const store = await readAssistantCronStore(paths)
  const localJob = tryResolveLocalAssistantCronJob(store, input.job)
  let jobId: string
  if (localJob) {
    jobId = resolveAssistantCronRunLookupId(store, input.job)
  } else {
    try {
      jobId = (await projectResolvedAssistantCronJob(input.vault, input.job)).job.jobId
    } catch (error) {
      if (!(error instanceof VaultCliError) || error.code !== 'ASSISTANT_CRON_JOB_NOT_FOUND') {
        throw error
      }
      jobId = normalizeRequiredAssistantCronText(input.job, 'job')
    }
  }
  const runs = await readAssistantCronRuns(paths, jobId)
  const limit = typeof input.limit === 'number' ? Math.max(1, input.limit) : 20

  return {
    jobId,
    runs: runs.slice(0, limit),
  }
}

export async function runAssistantCronJobNow(
  input: RunAssistantCronJobInput,
): Promise<AssistantCronRunExecutionResult> {
  const paths = resolveAssistantStatePaths(input.vault)
  await ensureAssistantCronState(paths)
  await repairPendingAssistantCronDeliveries({
    paths,
    vault: input.vault,
  })

  const claimed = await withAssistantCronWriteLock(paths, async () => {
    const resolved = await resolveAssistantCronJobForMutation({
      job: input.job,
      localVisibility: 'raw',
      paths,
      vault: input.vault,
    })
    const job =
      resolved.kind === 'local'
        ? {
            kind: 'local' as const,
            job: resolved.job,
          }
        : {
            kind: 'canonical' as const,
            source: resolved.source,
            runtimeState: resolved.runtimeState,
            job: resolved.job,
          }

    assertAssistantCronJobRunnableInRuntime({
      executionContext: input.executionContext,
      job,
      turnEnvironment: input.turnEnvironment ?? null,
    })

    return claimResolvedAssistantCronJob({
      paths,
      job,
    })
  })

  return executeClaimedAssistantCronJob({
    executionContext: input.executionContext,
    paths,
    signal: input.signal,
    turnEnvironment: input.turnEnvironment ?? null,
    trigger: input.trigger ?? 'manual',
    vault: input.vault,
    job: claimed,
  })
}

export async function processDueAssistantCronJobs(
  input: ProcessDueAssistantCronJobsInput,
): Promise<AssistantCronProcessDueResult> {
  return processDueAssistantCronJobsLocal(input)
}

export async function processDueAssistantCronJobsLocal(
  input: ProcessDueAssistantCronJobsInput,
): Promise<AssistantCronProcessDueResult> {
  const paths = resolveAssistantStatePaths(input.vault)
  await ensureAssistantCronState(paths)

  const limit =
    typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(1, Math.trunc(input.limit))
      : Number.POSITIVE_INFINITY
  const summary: AssistantCronProcessDueResult = {
    processed: 0,
    succeeded: 0,
    failed: 0,
  }
  if (input.shouldYield?.() === true) {
    return summary
  }

  await repairPendingAssistantCronDeliveries({
    onEvent: input.onEvent,
    paths,
    vault: input.vault,
  })
  if (input.shouldYield?.() === true) {
    return summary
  }

  await emitAssistantCronScanEvents({
    onEvent: input.onEvent,
    paths,
    routeValidationProfile:
      assistantCronDeliveryRouteValidationProfileForExecutionContext(
        input.executionContext,
      ),
    runtimeScopeInput: {
      executionContext: input.executionContext,
      shouldYieldBackgroundMaintenance:
        input.shouldYieldBackgroundMaintenance ?? null,
      turnEnvironment: input.turnEnvironment ?? null,
    },
    vault: input.vault,
  })

  while (!input.signal?.aborted && summary.processed < limit) {
    if (input.shouldYield?.() === true) {
      break
    }

    const claimed = await claimNextDueAssistantCronJob(paths, input.vault, {
      executionContext: input.executionContext,
      shouldYieldBackgroundMaintenance:
        input.shouldYieldBackgroundMaintenance ?? null,
      turnEnvironment: input.turnEnvironment ?? null,
    })
    if (!claimed) {
      break
    }

    let result: Awaited<ReturnType<typeof executeClaimedAssistantCronJob>>
    try {
      result = await executeClaimedAssistantCronJob({
        deliveryDispatchMode: input.deliveryDispatchMode,
        executionContext: input.executionContext,
        job: claimed,
        onEvent: input.onEvent,
        onTraceEvent: input.onTraceEvent,
        paths,
        shouldYield: input.shouldYield ?? null,
        shouldYieldBackgroundMaintenance:
          input.shouldYieldBackgroundMaintenance ?? null,
        signal: input.signal,
        trigger: 'scheduled',
        turnEnvironment: input.turnEnvironment ?? null,
        vault: input.vault,
      })
    } catch (error) {
      if (isAssistantCronBackgroundMaintenanceYieldError(error)) {
        summary.processed += 1
        break
      }

      throw error
    }
    recordAssistantCronProcessResult(summary, result.run)
    emitAssistantCronJobCompletedEvent({
      automationSlug: result.automationSlug,
      errorCode: result.runErrorCode,
      errorMessage: result.run.error,
      errorPresent: result.run.error !== null,
      failureContext: result.runFailureContext,
      retryScheduled: assistantCronRetryScheduled(result),
      job: result.job,
      onEvent: input.onEvent,
      occurrenceAt: nullableCronValue(result.run.scheduledOccurrenceAt),
      routeValidationProfile:
        assistantCronDeliveryRouteValidationProfileForExecutionContext(
          input.executionContext,
        ),
      runOutcome: result.run.outcome,
      sourceKind: claimed.kind === 'canonical' ? claimed.source.kind : 'local',
    })
    // Publish and dispatch queued output before another background decision
    // reads accepted-message history. The existing outbox owns retries.
    if (result.run.outcome === 'delivery_pending') break
  }

  return summary
}

function nullableCronValue<T>(value: T | undefined): T | null {
  return value ?? null
}

function recordAssistantCronProcessResult(
  summary: AssistantCronProcessDueResult,
  run: AssistantCronRunRecord,
): void {
  summary.processed += 1
  if (run.outcome === 'failed') {
    summary.failed += 1
  } else if (run.outcome === 'delivered' || (run.outcome === 'no_op'
    && run.reason !== 'background_maintenance_non_replayable_work')) {
    summary.succeeded += 1
  }
}

function assistantCronRetryScheduled(
  result: AssistantCronRunExecutionResult,
): boolean {
  return result.run.outcome === 'failed' &&
    !result.removedAfterRun &&
    result.job.enabled &&
    (result.run.reason === 'foreground_yielded' ||
      result.job.state.consecutiveFailures > 0) &&
    result.job.state.nextRunAt !== null
}

export { buildAssistantCronSchedule }

async function emitAssistantCronScanEvents(input: {
  onEvent?: (event: AssistantRunEvent) => void
  paths: ReturnType<typeof resolveAssistantStatePaths>
  routeValidationProfile: AssistantCronDeliveryRouteValidationProfile
  runtimeScopeInput?: AssistantCronRunnableProjectionInput
  vault: string
}): Promise<void> {
  if (!input.onEvent) {
    return
  }

  const [store, canonicalRecords, runtimeStore] = await Promise.all([
    readAssistantCronStore(input.paths),
    listCanonicalAssistantCronRecords(input.vault, ['active']),
    readAssistantCronCanonicalRuntimeStore(input.paths),
  ])
  const nowDate = new Date()
  const nowIso = nowDate.toISOString()
  const projection = buildRunnableAssistantCronJobProjection({
    canonicalRecords,
    localStore: store,
    now: nowDate,
    runtimeScopeInput: input.runtimeScopeInput ?? {},
    runtimeStore,
  })
  const visibleLocalStore = projection.visibleLocalStore
  const canonicalEntries = projection.canonicalEntries
  const jobs = projection.jobs
  const dueJobs = jobs.filter((job) => isAssistantCronJobDue(job, nowIso))

  input.onEvent({
    type: 'cron.scan.started',
    details: `${jobs.length} scheduled job(s), ${dueJobs.length} due`,
    safeDetails: 'cron_scan_started',
    failureContext: {
      canonicalJobs: canonicalEntries.length,
      dueJobs: dueJobs.length,
      localJobs: visibleLocalStore.jobs.length,
      loadedJobs: jobs.length,
    },
    providerKind: 'status',
    providerState: 'completed',
  })

  for (const job of jobs.slice(0, 50)) {
    const canonicalEntry = canonicalEntries.find(
      (entry) => resolveCanonicalAssistantCronJobId(entry.source) === job.jobId,
    )
    input.onEvent({
      type: 'cron.scan.job',
      details: 'scheduled job scan decision',
      safeDetails: resolveAssistantCronDueReason(job, nowIso),
      failureContext: {
        activeUntil:
          canonicalEntry?.source.kind === 'automation'
            ? canonicalEntry.source.activeUntil
            : null,
        due: isAssistantCronJobDue(job, nowIso),
        enabled: job.enabled,
        localTime:
          job.schedule.kind === 'dailyLocal' ? job.schedule.localTime : null,
        nextRunAt: job.state.nextRunAt,
        managedAutomationKind:
          canonicalEntry?.source.kind === 'automation' &&
          isRecognizedMurphOnboardingFollowupAutomation(canonicalEntry.source)
            ? 'onboarding_followup'
            : null,
        pendingDelivery: Boolean(job.state.pendingDeliveryIntentId),
        reason: resolveAssistantCronDueReason(job, nowIso),
        routeConfigured: assistantCronJobHasDeliveryRoute(
          job,
          input.routeValidationProfile,
        ),
        running: job.state.runningAt !== null,
        scheduleKind: job.schedule.kind,
        sourceKind: canonicalEntry?.source.kind ?? 'local',
        timeZone:
          canonicalEntry && 'timeZone' in canonicalEntry.source
            ? canonicalEntry.source.timeZone
            : null,
        runtimeStatePresent: canonicalEntry?.runtimeStatePresent ?? true,
      },
      providerKind: 'status',
      providerState: 'completed',
    })
  }
}

function emitAssistantCronJobCompletedEvent(input: {
  automationSlug: string | null
  errorCode: string | null
  errorMessage: string | null
  errorPresent: boolean
  failureContext?: Awaited<
    ReturnType<typeof executeClaimedAssistantCronJob>
  >['runFailureContext']
  retryScheduled: boolean
  job: AssistantCronJob
  onEvent?: (event: AssistantRunEvent) => void
  occurrenceAt: string | null
  routeValidationProfile: AssistantCronDeliveryRouteValidationProfile
  runOutcome: AssistantCronRunRecord['outcome']
  sourceKind: string
}): void {
  const safeDetails =
    input.runOutcome === 'skipped_gate' && input.errorPresent
      ? 'cron_job_skipped_gate'
      : resolveAssistantCronCompletedSafeDetails(input.runOutcome)

  input.onEvent?.({
    type: 'cron.job.completed',
    details: 'scheduled job run completed',
    safeDetails,
    ...(input.errorMessage
      ? {
          safeErrorMessage: sanitizeAssistantAutomationFailureText(
            input.errorMessage,
          ),
        }
      : {}),
    failureContext: {
      automationSlug: input.automationSlug,
      ...input.failureContext,
      // Typed VaultCliError code (e.g. ASSISTANT_CODEX_USAGE_LIMIT) so
      // provider-level outages are queryable in the persisted hosted runtime
      // log; the June 2026 quota incident was invisible there.
      errorCode: input.errorCode,
      errorPresent: input.errorPresent,
      retryScheduled: input.retryScheduled,
      occurrenceAt: input.occurrenceAt,
      routeConfigured: assistantCronJobHasDeliveryRoute(
        input.job,
        input.routeValidationProfile,
      ),
      runOutcome: input.runOutcome,
      ...(input.runOutcome === 'delivery_pending'
        ? { deliveryFingerprint: fingerprintAssistantCronDelivery(
            input.job.jobId,
            input.job.state.pendingDeliveryIntentId,
          ) }
        : {}),
      scheduleKind: input.job.schedule.kind,
      sourceKind: input.sourceKind,
    },
    providerKind: 'status',
    providerState: 'completed',
  })
}

function resolveAssistantCronCompletedSafeDetails(
  outcome: AssistantCronRunRecord['outcome'],
): string {
  switch (outcome) {
    case 'delivered':
      return 'cron_job_delivered'
    case 'delivery_pending':
      return 'cron_job_delivery_pending'
    case 'no_op':
      return 'cron_job_no_op'
    case 'expired':
      return 'cron_job_expired'
    case 'skipped_gate':
      return 'cron_job_skipped_gate'
    case 'failed':
      return 'cron_job_enqueue_failed'
  }
}

function resolveAssistantCronDueReason(job: AssistantCronJob, nowIso: string): string {
  if (!job.enabled) {
    return 'disabled'
  }

  if (job.state.runningAt !== null) {
    return 'running'
  }

  if (job.state.pendingDeliveryIntentId) {
    return 'delivery_pending'
  }

  if (job.state.nextRunAt === null) {
    return 'no_next_run'
  }

  return isAssistantCronJobDue(job, nowIso) ? 'due' : 'not_due'
}

function assistantCronDeliveryRouteValidationProfileForExecutionContext(
  executionContext: AssistantExecutionContext | null | undefined,
): AssistantCronDeliveryRouteValidationProfile {
  const hostedMemberId = executionContext?.hosted?.memberId
  return typeof hostedMemberId === 'string' && hostedMemberId.trim().length > 0
    ? 'hosted'
    : 'local'
}

function assistantCronJobHasDeliveryRoute(
  job: AssistantCronJob,
  profile: AssistantCronDeliveryRouteValidationProfile,
): boolean {
  if (job.scheduledLog) {
    return true
  }

  if (!job.target.channel) {
    return false
  }

  try {
    validateAssistantCronDeliveryTarget(job.target, profile)
    return true
  } catch (error) {
    if (error instanceof VaultCliError) {
      return false
    }
    throw error
  }
}
