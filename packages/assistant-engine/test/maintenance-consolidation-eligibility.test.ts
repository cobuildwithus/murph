import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initializeVault, upsertMemory } from '@murphai/core'
import {
  appendAssistantCronRun,
  ensureAssistantCronState,
} from '../src/assistant/cron/store.js'
import {
  readAssistantGroupRoomModelState,
  replaceAssistantGroupRoomModel,
} from '../src/assistant/group-room-model.js'
import {
  evaluateManagedMaintenanceConsolidationEligibility,
  GROUP_ROOM_MODEL_IDLE_AGING_INTERVAL_MS,
} from '../src/assistant/maintenance-consolidation-eligibility.js'
import {
  MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
  MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
} from '../src/assistant/managed-automations.js'
import { resolveAssistantStatePaths } from '../src/assistant/store/paths.js'
import {
  appendAssistantTranscriptEntries,
  resolveAssistantSession,
} from '../src/assistant/store.js'

const cleanupPaths: string[] = []

afterEach(async () => {
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop()
    if (target) {
      await rm(target, { force: true, recursive: true })
    }
  }
})

async function createVaultFixture(prefix: string) {
  const parentRoot = await mkdtemp(join(tmpdir(), prefix))
  cleanupPaths.push(parentRoot)
  const vaultRoot = join(parentRoot, 'vault')
  await initializeVault({ vaultRoot, timezone: 'UTC' })
  const paths = resolveAssistantStatePaths(vaultRoot)
  await ensureAssistantCronState(paths)
  return { paths, vaultRoot }
}

async function recordRun(input: {
  finishedAt: string
  jobId: string
  outcome: 'delivered' | 'no_op' | 'skipped_gate' | 'failed'
  paths: ReturnType<typeof resolveAssistantStatePaths>
  reason: string
  startedAt: string
}) {
  await appendAssistantCronRun(input.paths, {
    schema: 'murph.assistant-cron-run.v1',
    runId: `run_${Math.random().toString(36).slice(2)}`,
    jobId: input.jobId,
    trigger: 'scheduled',
    outcome: input.outcome,
    reason: input.reason,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    sessionId: null,
    response: null,
    responseLength: 0,
    error: null,
    notificationDecision: null,
    scheduledOccurrenceAt: input.startedAt,
  })
}

describe('evaluateManagedMaintenanceConsolidationEligibility', () => {
  it('fails open on the first overnight memory pass and skips unchanged passes thereafter', async () => {
    const { paths, vaultRoot } = await createVaultFixture('murph-maint-elig-mem-')
    const automationId = MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID

    await upsertMemory(vaultRoot, {
      now: new Date('2026-12-01T12:00:00.000Z'),
      section: 'Preferences',
      text: 'Prefers concise summaries.',
    })

    // First pass: no completed run exists yet -> must run.
    await expect(
      evaluateManagedMaintenanceConsolidationEligibility({
        automationId,
        now: new Date('2026-12-02T03:15:00.000Z'),
        occurrenceAt: '2026-12-02T03:15:00.000Z',
        paths,
        vaultRoot,
      }),
    ).resolves.toEqual({ eligibleSinceAt: null, kind: 'run' })

    // Interrupted non-replayable run does not satisfy completion -> still runs.
    await recordRun({
      finishedAt: '2026-12-02T03:15:30.000Z',
      jobId: automationId,
      outcome: 'no_op',
      paths,
      reason: 'background_maintenance_non_replayable_work',
      startedAt: '2026-12-02T03:15:00.000Z',
    })
    await expect(
      evaluateManagedMaintenanceConsolidationEligibility({
        automationId,
        now: new Date('2026-12-04T03:15:00.000Z'),
        occurrenceAt: '2026-12-04T03:15:00.000Z',
        paths,
        vaultRoot,
      }),
    ).resolves.toEqual({ eligibleSinceAt: null, kind: 'run' })

    // Real completed run -> subsequent unchanged pass skips with no wake.
    await recordRun({
      finishedAt: '2026-12-04T03:15:20.000Z',
      jobId: automationId,
      outcome: 'no_op',
      paths,
      reason: 'no_delivery',
      startedAt: '2026-12-04T03:15:00.000Z',
    })
    await expect(
      evaluateManagedMaintenanceConsolidationEligibility({
        automationId,
        now: new Date('2026-12-07T03:15:00.000Z'),
        occurrenceAt: '2026-12-07T03:15:00.000Z',
        paths,
        vaultRoot,
      }),
    ).resolves.toEqual({
      kind: 'skip',
      reason: 'No new conversation messages or memory changes since the last consolidation.',
      wakeAfterAt: null,
    })

    // Editing memory after lastCompleted.finishedAt makes the pass eligible again.
    await upsertMemory(vaultRoot, {
      now: new Date('2026-12-06T18:00:00.000Z'),
      section: 'Context',
      text: 'Training for a spring half marathon.',
    })
    await expect(
      evaluateManagedMaintenanceConsolidationEligibility({
        automationId,
        now: new Date('2026-12-07T03:15:00.000Z'),
        occurrenceAt: '2026-12-07T03:15:00.000Z',
        paths,
        vaultRoot,
      }),
    ).resolves.toEqual({
      eligibleSinceAt: '2026-12-06T18:00:00.000Z',
      kind: 'run',
    })
  })

  it('catches conversation messages committed during the prior maintenance run window', async () => {
    const { paths, vaultRoot } = await createVaultFixture('murph-maint-elig-race-')
    const automationId = MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID
    await recordRun({
      finishedAt: '2026-12-04T03:15:30.000Z',
      jobId: automationId,
      outcome: 'no_op',
      paths,
      reason: 'no_delivery',
      startedAt: '2026-12-04T03:15:00.000Z',
    })

    const resolved = await resolveAssistantSession({
      channel: 'linq',
      createIfMissing: true,
      now: new Date('2026-12-04T03:15:10.000Z'),
      participantId: 'member-1',
      threadId: 'thread-1',
      threadIsDirect: true,
      vault: vaultRoot,
    })
    await appendAssistantTranscriptEntries(vaultRoot, resolved.session.sessionId, [
      {
        createdAt: '2026-12-04T03:15:10.000Z',
        kind: 'user',
        text: 'Please remember I switched to morning workouts.',
      },
    ])

    await expect(
      evaluateManagedMaintenanceConsolidationEligibility({
        automationId,
        now: new Date('2026-12-07T03:15:00.000Z'),
        occurrenceAt: '2026-12-07T03:15:00.000Z',
        paths,
        vaultRoot,
      }),
    ).resolves.toEqual({
      eligibleSinceAt: '2026-12-04T03:15:10.000Z',
      kind: 'run',
    })
  })

  it('sleeps indefinitely for empty group rooms and defers present rooms to a 28-day aging cadence', async () => {
    const { paths, vaultRoot } = await createVaultFixture('murph-maint-elig-group-')
    const automationId = MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID
    const lastFinishedAt = '2026-12-01T04:10:20.000Z'

    await recordRun({
      finishedAt: lastFinishedAt,
      jobId: automationId,
      outcome: 'no_op',
      paths,
      reason: 'no_delivery',
      startedAt: '2026-12-01T04:10:00.000Z',
    })

    // Missing room model + no new group messages -> sleep with no wake.
    await expect(
      evaluateManagedMaintenanceConsolidationEligibility({
        automationId,
        now: new Date('2026-12-04T04:10:00.000Z'),
        occurrenceAt: '2026-12-04T04:10:00.000Z',
        paths,
        vaultRoot,
      }),
    ).resolves.toEqual({
      kind: 'skip',
      reason: 'No new group conversation or room model changes since the last consolidation.',
      wakeAfterAt: null,
    })

    // Create a room model before a newer completed pass, then verify 28-day aging deferral.
    const missing = await readAssistantGroupRoomModelState({ vaultRoot })
    if (missing.kind !== 'missing') throw new Error('Expected missing room model')
    await replaceAssistantGroupRoomModel({
      body: '## People\n- Alex keeps score.',
      expectedDigest: missing.digest,
      vaultRoot,
    })
    const completedAfterSave = new Date(Date.now() + 5_000)
    const completedStarted = new Date(completedAfterSave.getTime() - 1_000)
    await recordRun({
      finishedAt: completedAfterSave.toISOString(),
      jobId: automationId,
      outcome: 'no_op',
      paths,
      reason: 'no_delivery',
      startedAt: completedStarted.toISOString(),
    })
    // A subsequent skipped_gate run must not shift the 28-day aging anchor.
    await recordRun({
      finishedAt: new Date(completedAfterSave.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString(),
      jobId: automationId,
      outcome: 'skipped_gate',
      paths,
      reason: 'lifecycle_precondition',
      startedAt: new Date(completedAfterSave.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString(),
    })

    const expectedAgingWakeAt = new Date(
      completedAfterSave.getTime() + GROUP_ROOM_MODEL_IDLE_AGING_INTERVAL_MS,
    ).toISOString()
    const midWindow = new Date(completedAfterSave.getTime() + 10 * 24 * 60 * 60 * 1000)
    await expect(
      evaluateManagedMaintenanceConsolidationEligibility({
        automationId,
        now: midWindow,
        occurrenceAt: midWindow.toISOString(),
        paths,
        vaultRoot,
      }),
    ).resolves.toEqual({
      kind: 'skip',
      reason: 'No new group conversation or room model changes since the last consolidation.',
      wakeAfterAt: expectedAgingWakeAt,
    })

    // At >= 28 days, aging pass becomes eligible.
    const atAging = new Date(completedAfterSave.getTime() + GROUP_ROOM_MODEL_IDLE_AGING_INTERVAL_MS + 60_000)
    await expect(
      evaluateManagedMaintenanceConsolidationEligibility({
        automationId,
        now: atAging,
        occurrenceAt: midWindow.toISOString(),
        paths,
        vaultRoot,
      }),
    ).resolves.toEqual({
      eligibleSinceAt: expectedAgingWakeAt,
      kind: 'run',
    })
  })
})
