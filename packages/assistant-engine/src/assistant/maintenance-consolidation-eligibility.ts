import { readMemoryDocument } from '@murphai/core'
import { readAssistantCronRuns } from './cron/store.js'
import { readAssistantGroupRoomModelState } from './group-room-model.js'
import {
  readAssistantMaintenanceConversationEvidence,
  type AssistantMaintenanceProfile,
} from './maintenance-evidence.js'
import {
  MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
  MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
} from './managed-automation-ids.js'
import type { AssistantStatePaths } from './store/paths.js'

// Group room notes age out Open loops after ~1 month and Said and done / Room
// language after ~2 months. When a room is completely quiet, defer maintenance
// to this interval instead of waking twice a week to no-op.
export const GROUP_ROOM_MODEL_IDLE_AGING_INTERVAL_MS =
  28 * 24 * 60 * 60 * 1000

const OVERNIGHT_MEMORY_UNCHANGED_SKIP_REASON =
  'No new conversation messages or memory changes since the last consolidation.'
const GROUP_ROOM_MODEL_UNCHANGED_SKIP_REASON =
  'No new group conversation or room model changes since the last consolidation.'
const BACKGROUND_MAINTENANCE_NON_REPLAYABLE_WORK_REASON =
  'background_maintenance_non_replayable_work'

export type ManagedMaintenanceConsolidationEligibility =
  | {
      /** Earliest timestamp at which new work or aging made this pass eligible; null when failing open. */
      eligibleSinceAt: string | null
      kind: 'run'
    }
  | {
      kind: 'skip'
      reason: string
      wakeAfterAt: string | null
    }

/**
 * Decides whether a scheduled maintenance consolidation pass can skip without
 * entering the model (or waking a container). Fails open whenever no prior
 * completed pass exists or any local evidence/state read is uncertain.
 */
export async function evaluateManagedMaintenanceConsolidationEligibility(input: {
  automationId: string
  now: Date
  occurrenceAt: string
  paths: AssistantStatePaths
  signal?: AbortSignal | null
  vaultRoot: string
}): Promise<ManagedMaintenanceConsolidationEligibility> {
  const profile = resolveManagedMaintenanceEligibilityProfile(input.automationId)
  if (!profile) {
    return { eligibleSinceAt: null, kind: 'run' }
  }

  input.signal?.throwIfAborted()
  const lastCompleted = await readLastCompletedMaintenanceRunWindow({
    automationId: input.automationId,
    paths: input.paths,
  })
  input.signal?.throwIfAborted()
  if (!lastCompleted) {
    return { eligibleSinceAt: null, kind: 'run' }
  }

  const evidence = await readAssistantMaintenanceConversationEvidence({
    afterMs: lastCompleted.startedMs,
    now: input.now,
    profile,
    vault: input.vaultRoot,
  })
  input.signal?.throwIfAborted()
  if (evidence.status === 'unavailable') {
    return { eligibleSinceAt: null, kind: 'run' }
  }
  if (evidence.latestCreatedAt !== null) {
    const latestEvidenceMs = Date.parse(evidence.latestCreatedAt)
    if (!Number.isFinite(latestEvidenceMs)) {
      return { eligibleSinceAt: null, kind: 'run' }
    }
    if (latestEvidenceMs >= lastCompleted.startedMs) {
      return {
        eligibleSinceAt: evidence.earliestCreatedAtAfter ?? evidence.latestCreatedAt,
        kind: 'run',
      }
    }
  }

  if (profile === 'member-memory') {
    return await evaluateMemberMemoryConsolidationState({
      lastCompletedFinishedMs: lastCompleted.finishedMs,
      signal: input.signal,
      vaultRoot: input.vaultRoot,
    })
  }

  return await evaluateGroupRoomModelConsolidationState({
    lastCompletedFinishedMs: lastCompleted.finishedMs,
    now: input.now,
    occurrenceAt: input.occurrenceAt,
    signal: input.signal,
    vaultRoot: input.vaultRoot,
  })
}

function resolveManagedMaintenanceEligibilityProfile(
  automationId: string,
): AssistantMaintenanceProfile | null {
  if (automationId === MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID) {
    return 'member-memory'
  }
  if (automationId === MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID) {
    return 'group-room-model'
  }
  return null
}

async function readLastCompletedMaintenanceRunWindow(input: {
  automationId: string
  paths: AssistantStatePaths
}): Promise<{ finishedMs: number; startedMs: number } | null> {
  let runs: Awaited<ReturnType<typeof readAssistantCronRuns>>
  try {
    runs = await readAssistantCronRuns(input.paths, input.automationId, {
      quarantineCorrupt: false,
    })
  } catch {
    return null
  }
  const latestCompleted = runs.find(
    (run) =>
      run.outcome === 'delivered' ||
      (run.outcome === 'no_op' &&
        run.reason !== BACKGROUND_MAINTENANCE_NON_REPLAYABLE_WORK_REASON),
  )
  if (!latestCompleted) {
    return null
  }

  const startedMs = Date.parse(latestCompleted.startedAt)
  const finishedMs = Date.parse(latestCompleted.finishedAt)
  if (!Number.isFinite(startedMs) || !Number.isFinite(finishedMs)) {
    return null
  }
  return { finishedMs, startedMs }
}

async function evaluateMemberMemoryConsolidationState(input: {
  lastCompletedFinishedMs: number
  signal?: AbortSignal | null
  vaultRoot: string
}): Promise<ManagedMaintenanceConsolidationEligibility> {
  let document: Awaited<ReturnType<typeof readMemoryDocument>>
  try {
    document = await readMemoryDocument(input.vaultRoot)
  } catch {
    input.signal?.throwIfAborted()
    return { eligibleSinceAt: null, kind: 'run' }
  }
  input.signal?.throwIfAborted()

  if (!document.exists || document.records.length === 0) {
    return {
      kind: 'skip',
      reason: OVERNIGHT_MEMORY_UNCHANGED_SKIP_REASON,
      wakeAfterAt: null,
    }
  }

  const timestamps = [
    document.updatedAt,
    ...document.records.map((record) => record.updatedAt),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0)
  if (timestamps.length === 0) {
    return { eligibleSinceAt: null, kind: 'run' }
  }

  let earliestNewEditMs = Number.POSITIVE_INFINITY
  for (const timestamp of timestamps) {
    const parsedMs = Date.parse(timestamp)
    if (!Number.isFinite(parsedMs)) {
      return { eligibleSinceAt: null, kind: 'run' }
    }
    if (parsedMs > input.lastCompletedFinishedMs && parsedMs < earliestNewEditMs) {
      earliestNewEditMs = parsedMs
    }
  }
  if (Number.isFinite(earliestNewEditMs)) {
    return {
      eligibleSinceAt: new Date(earliestNewEditMs).toISOString(),
      kind: 'run',
    }
  }

  return {
    kind: 'skip',
    reason: OVERNIGHT_MEMORY_UNCHANGED_SKIP_REASON,
    wakeAfterAt: null,
  }
}

async function evaluateGroupRoomModelConsolidationState(input: {
  lastCompletedFinishedMs: number
  now: Date
  occurrenceAt: string
  signal?: AbortSignal | null
  vaultRoot: string
}): Promise<ManagedMaintenanceConsolidationEligibility> {
  let state: Awaited<ReturnType<typeof readAssistantGroupRoomModelState>>
  try {
    state = await readAssistantGroupRoomModelState({
      vaultRoot: input.vaultRoot,
    })
  } catch {
    input.signal?.throwIfAborted()
    return { eligibleSinceAt: null, kind: 'run' }
  }
  input.signal?.throwIfAborted()

  if (state.kind === 'unavailable') {
    return { eligibleSinceAt: null, kind: 'run' }
  }
  if (state.kind === 'missing') {
    return {
      kind: 'skip',
      reason: GROUP_ROOM_MODEL_UNCHANGED_SKIP_REASON,
      wakeAfterAt: null,
    }
  }

  const compiledMs =
    typeof state.compiledAt === 'string' ? Date.parse(state.compiledAt) : Number.NaN
  if (!Number.isFinite(compiledMs)) {
    return { eligibleSinceAt: null, kind: 'run' }
  }
  if (compiledMs > input.lastCompletedFinishedMs) {
    return {
      eligibleSinceAt: new Date(compiledMs).toISOString(),
      kind: 'run',
    }
  }

  const agingWakeAtMs =
    input.lastCompletedFinishedMs + GROUP_ROOM_MODEL_IDLE_AGING_INTERVAL_MS
  const occurrenceMs = Date.parse(input.occurrenceAt)
  const nowMs = input.now.getTime()
  const referenceMs = Number.isFinite(occurrenceMs)
    ? Math.max(nowMs, occurrenceMs)
    : nowMs
  if (!Number.isFinite(referenceMs) || referenceMs >= agingWakeAtMs) {
    return {
      eligibleSinceAt: new Date(agingWakeAtMs).toISOString(),
      kind: 'run',
    }
  }

  return {
    kind: 'skip',
    reason: GROUP_ROOM_MODEL_UNCHANGED_SKIP_REASON,
    wakeAfterAt: new Date(agingWakeAtMs).toISOString(),
  }
}
