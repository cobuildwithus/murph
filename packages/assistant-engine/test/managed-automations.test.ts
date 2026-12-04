import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HOSTED_RUNTIME_PROCESS_ENV,
} from '@murphai/hosted-execution/env'
import { AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG } from '@murphai/contracts'
import { MURPH_WEEKLY_USAGE_OPTIMIZER_AUTOMATION } from '../src/assistant/weekly-usage-optimizer.js'

type StoredAutomationRecord = {
  activeUntil?: string | null
  automationId: string
  assistantTargetOverride?: {
    model?: string | null
    modelProvider?: string | null
    reasoningEffort?: string | null
  } | null
  continuityPolicy: 'fresh' | 'preserve'
  contextReferences?: Array<{ entityId: string; entityKind: string }>
  instructions: string
  route: {
    channel: string
    deliverySource?: { kind: 'linq'; fromPhoneNumber: string } | null
    deliveryTarget: string | null
    identityId: string | null
    participantId: string | null
    threadIsDirect?: boolean | null
    threadId: string | null
  }
  schedule:
    | { kind: 'at'; at: string }
    | { kind: 'cron'; expression: string }
    | { kind: 'dailyLocal'; localTime: string }
    | {
        activityKind?: string
        after: string
        kind: 'deviceActivity'
        source?: 'whoop' | 'whoop_v2'
      }
    | { kind: 'every'; everyMs: number }
  slug: string
  status: 'active' | 'paused' | 'archived'
  summary: string | null
  tags: string[]
  title: string
  updatedAt?: string
}

const managedAutomationMocks = vi.hoisted(() => ({
  applyAssistantSelfDeliveryTargetDefaults: vi.fn(),
  clearAssistantCronCanonicalContinuityBindings: vi.fn(),
  getAssistantChannelAdapter: vi.fn(),
  inferAssistantBindingDelivery: vi.fn(),
  listAutomations: vi.fn(),
  loadVault: vi.fn(),
  readAssistantCronCanonicalRuntimeStore: vi.fn(),
  patchAutomation: vi.fn(),
  prepareExperimentLifecycleAutomations: vi.fn(),
  reconcileAutomationSupportSeriesNamespace: vi.fn(),
  records: new Map<string, StoredAutomationRecord>(),
  showAutomation: vi.fn(),
  upsertAssistantCronAutomation: vi.fn(),
  upsertAutomation: vi.fn(),
}))

vi.mock('@murphai/core', () => ({
  isVaultError: (error: unknown) => Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.startsWith('VAULT_'),
  ),
  listAutomations: managedAutomationMocks.listAutomations,
  loadVault: managedAutomationMocks.loadVault,
  patchAutomation: managedAutomationMocks.patchAutomation,
  reconcileAutomationSupportSeriesNamespace:
    managedAutomationMocks.reconcileAutomationSupportSeriesNamespace,
  showAutomation: managedAutomationMocks.showAutomation,
  upsertAutomation: managedAutomationMocks.upsertAutomation,
}))

vi.mock('../src/assistant/experiment-support-automations.ts', () => ({
  prepareExperimentLifecycleAutomations:
    managedAutomationMocks.prepareExperimentLifecycleAutomations,
}))

vi.mock('../src/assistant/cron/runtime-state.ts', () => ({
  clearAssistantCronCanonicalContinuityBindings:
    managedAutomationMocks.clearAssistantCronCanonicalContinuityBindings,
  readAssistantCronCanonicalRuntimeStore: managedAutomationMocks.readAssistantCronCanonicalRuntimeStore,
}))

vi.mock('../src/assistant/cron/authoring.ts', () => ({
  upsertAssistantCronAutomation:
    managedAutomationMocks.upsertAssistantCronAutomation,
}))

vi.mock('@murphai/operator-config/operator-config', () => ({
  applyAssistantSelfDeliveryTargetDefaults:
    managedAutomationMocks.applyAssistantSelfDeliveryTargetDefaults,
}))

vi.mock('@murphai/operator-config/assistant/current-delivery-route', () => ({
  getAssistantAutomationRouteDeliverabilityIssue: vi.fn((route) => {
    if (!route?.channel) {
      return {
        code: 'channel_required',
        message: 'channel required',
      }
    }

    if (
      route.channel === 'linq' &&
      route.deliveryTarget &&
      /^h1_[a-f0-9]{24}$/iu.test(route.deliveryTarget.trim())
    ) {
      return {
        code: 'linq_private_delivery_target',
        message: 'private delivery target',
      }
    }

    if (!route.deliveryTarget && !route.participantId && !route.threadId) {
      return {
        code: 'route_required',
        message: 'route required',
      }
    }

    return null
  }),
  looksLikePrivateAssistantRoutePlaceholder: vi.fn((value: string | null | undefined) =>
    value !== null &&
    value !== undefined &&
    /^h1_[a-f0-9]{24}$/iu.test(value.trim()),
  ),
  resolveAssistantDeliveryRouteWithCurrentRoute: vi.fn((route) => route),
  stripPrivateAssistantRoutePlaceholders: vi.fn((route) => route),
}))

vi.mock('../src/assistant/channel-adapters.ts', () => ({
  getAssistantChannelAdapter: managedAutomationMocks.getAssistantChannelAdapter,
  // The shared route rules in cron/targets.ts resolve binding deliveries
  // through the channel adapters; managed seeds always carry explicit routes.
  inferAssistantBindingDelivery: managedAutomationMocks.inferAssistantBindingDelivery,
}))

import {
  MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION,
  MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
  MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
  MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_PRIVATE_SUMMARY,
  buildMurphManagedJournalCalendarWindowInstructions,
  MURPH_JOURNAL_CONNECTED_CONTEXT_AFTERNOON_AUTOMATION_ID,
  MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID,
  MURPH_MANAGED_AUTOMATIONS,
  MURPH_ONBOARDING_FOLLOWUP_AUTOMATION,
  MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
  MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
  MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
  MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
  MURPH_RETIRED_PERSONAL_PATTERNS_UPDATE_AUTOMATION_ID,
  MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
  MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID,
  applyMurphManagedAutomations,
  ensureAutomaticMealCloseoutAutomation,
  resolveMurphManagedAutomationSeed,
  resolveMurphManagedMaintenancePolicy,
  type MurphManagedAutomationSeed,
} from '../src/assistant/managed-automations.ts'
import { ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG } from '../src/assistant/automation-tags.ts'
import { findNextAssistantCronOccurrence } from '../src/assistant/cron/schedule.ts'

const vaultRoot = '/tmp/murph-managed-automations/vault'

const defaultRoute = {
  channel: 'telegram',
  deliveryTarget: 'telegram-thread-1',
  identityId: null,
  participantId: null,
  threadId: null,
}

const groupChatRoute = {
  channel: 'linq',
  deliverySource: null,
  deliveryTarget: 'linq-group-chat',
  identityId: 'linq-identity',
  participantId: 'linq-participant',
  threadId: 'linq-group-thread',
  threadIsDirect: false,
}

const EXPECTED_MANAGED_SPREAD_CRONS = {
  digest: { kind: 'cron', expression: '30 10 * * 2' },
  insight: { kind: 'cron', expression: '0 13 * * 0' },
} as const

const legacyOnboardingFollowupInstructions = [
  'This scheduled check helps continue Murph setup.',
  '',
  'First inspect onboarding status with `vault-cli assistant onboarding status`.',
  '',
  'If onboarding is completed or declined, run `vault-cli automation set-status finish-onboarding-followup --status archived` and return skip.',
  '',
  'If onboarding is still open, offer one brief, natural in-chat message inviting setup to continue. Keep it low-pressure, do not mention internal state, and do not use a fixed script.',
].join('\n')

beforeEach(() => {
  managedAutomationMocks.clearAssistantCronCanonicalContinuityBindings.mockReset().mockResolvedValue(false)
  managedAutomationMocks.readAssistantCronCanonicalRuntimeStore.mockReset().mockResolvedValue({ version: 1, jobs: [] })
  managedAutomationMocks.prepareExperimentLifecycleAutomations
    .mockReset()
    .mockResolvedValue({ processedCount: 0, seeds: [] })
  managedAutomationMocks.loadVault
    .mockReset()
    .mockResolvedValue({
      metadata: { vaultId: 'vault_managed_automations_test' },
    })
  managedAutomationMocks.records.clear()
  managedAutomationMocks.listAutomations
    .mockReset()
    .mockImplementation(async () => ({
      count: managedAutomationMocks.records.size,
      items: [...managedAutomationMocks.records.values()],
    }))
  managedAutomationMocks.getAssistantChannelAdapter
    .mockReset()
    .mockImplementation((channel) => channel ? { channel } : null)
  managedAutomationMocks.inferAssistantBindingDelivery
    .mockReset()
    .mockImplementation(() => null)
  managedAutomationMocks.applyAssistantSelfDeliveryTargetDefaults
    .mockReset()
    .mockResolvedValue({
      channel: null,
      deliveryTarget: null,
      identityId: null,
      participantId: null,
      threadId: null,
    })
  managedAutomationMocks.showAutomation
    .mockReset()
    .mockImplementation(async (input: { automationId?: string; slug?: string }) => {
      if (input.automationId) {
        return managedAutomationMocks.records.get(input.automationId) ?? null
      }
      if (input.slug) {
        return [...managedAutomationMocks.records.values()]
          .find((record) => record.slug === input.slug) ?? null
      }
      return null
    })
  managedAutomationMocks.upsertAutomation
    .mockReset()
    .mockImplementation(async (input: {
      activeUntil?: string | null
      automationId?: string
      assistantTargetOverride?: StoredAutomationRecord['assistantTargetOverride']
      continuityPolicy: 'fresh' | 'preserve'
      contextReferences?: StoredAutomationRecord['contextReferences']
      instructions: string
      route: StoredAutomationRecord['route']
      schedule: StoredAutomationRecord['schedule']
      slug?: string
      status: StoredAutomationRecord['status']
      summary?: string
      tags?: string[]
      title: string
    }) => {
      const automationId = input.automationId ?? `automation_${managedAutomationMocks.records.size + 1}`
      const existing = managedAutomationMocks.records.get(automationId) ?? null
      const record: StoredAutomationRecord = {
        activeUntil:
          input.activeUntil === undefined
            ? existing?.activeUntil ?? null
            : input.activeUntil,
        automationId,
        assistantTargetOverride:
          input.assistantTargetOverride === undefined
            ? existing?.assistantTargetOverride ?? null
            : input.assistantTargetOverride,
        continuityPolicy: input.continuityPolicy,
        contextReferences:
          input.contextReferences === undefined
            ? existing?.contextReferences ?? []
            : [...input.contextReferences],
        instructions: input.instructions,
        route: input.route,
        schedule: input.schedule,
        slug: input.slug ?? existing?.slug ?? input.title.toLowerCase().replace(/\s+/gu, '-'),
        status: input.status,
        summary: input.summary ?? existing?.summary ?? null,
        tags: input.tags ?? [],
        title: input.title,
      }

      managedAutomationMocks.records.set(record.automationId, record)
      return {
        auditPath: 'audit/mock.jsonl',
        created: !existing,
        record,
      }
    })
  managedAutomationMocks.patchAutomation
    .mockReset()
    .mockImplementation(async (input: {
      activeUntil?: string | null
      assistantTargetOverride?: StoredAutomationRecord['assistantTargetOverride']
      continuityPolicy?: 'fresh' | 'preserve'
      contextReferences?: StoredAutomationRecord['contextReferences']
      expectedUpdatedAt?: string
      instructions?: string
      lookup: string
      route?: StoredAutomationRecord['route']
      schedule?: StoredAutomationRecord['schedule']
      slug?: string
      status?: StoredAutomationRecord['status']
      summary?: string | null
      tags?: string[]
      title?: string
    }) => {
      const existing = [...managedAutomationMocks.records.values()]
        .find((record) =>
          record.automationId === input.lookup || record.slug === input.lookup
        )
      if (!existing) {
        throw Object.assign(new Error('Automation was not found.'), {
          code: 'VAULT_AUTOMATION_MISSING',
        })
      }
      if (
        input.expectedUpdatedAt !== undefined &&
        input.expectedUpdatedAt !== existing.updatedAt
      ) {
        throw Object.assign(new Error('Automation changed before the patch could be applied.'), {
          code: 'VAULT_AUTOMATION_CONFLICT',
        })
      }

      const record: StoredAutomationRecord = {
        ...existing,
        activeUntil:
          input.activeUntil === undefined
            ? existing.activeUntil
            : input.activeUntil,
        assistantTargetOverride:
          input.assistantTargetOverride === undefined
            ? existing.assistantTargetOverride
            : input.assistantTargetOverride,
        continuityPolicy: input.continuityPolicy ?? existing.continuityPolicy,
        contextReferences:
          input.contextReferences === undefined
            ? existing.contextReferences
            : [...input.contextReferences],
        instructions: input.instructions ?? existing.instructions,
        route: input.route ?? existing.route,
        schedule: input.schedule ?? existing.schedule,
        slug: input.slug ?? existing.slug,
        status: input.status ?? existing.status,
        summary: input.summary === undefined ? existing.summary : input.summary,
        tags: (input.tags ?? existing.tags).filter(
          (tag) => tag !== 'system:managed-automation:route-unavailable-pause',
        ),
        title: input.title ?? existing.title,
      }

      managedAutomationMocks.records.set(record.automationId, record)
      return {
        auditPath: 'audit/mock.jsonl',
        created: false,
        record,
      }
    })
  managedAutomationMocks.upsertAssistantCronAutomation
    .mockReset()
    .mockImplementation(async (input: {
      activeUntil?: string | null
      instructions: string
      route: StoredAutomationRecord['route']
      schedule: StoredAutomationRecord['schedule']
      slug: string
      summary?: string | null
      tags?: string[]
      title: string
    }) => {
      const existing = [...managedAutomationMocks.records.values()]
        .find((record) => record.slug === input.slug)
      if (!existing || existing.status === 'archived') {
        return null
      }
      const record: StoredAutomationRecord = {
        ...existing,
        activeUntil:
          input.activeUntil === undefined
            ? existing.activeUntil
            : input.activeUntil,
        instructions: input.instructions,
        route: input.route,
        schedule: input.schedule,
        summary: input.summary ?? existing.summary,
        tags: (input.tags ?? existing.tags).filter(
          (tag) => tag !== 'system:managed-automation:route-unavailable-pause',
        ),
        title: input.title,
      }
      managedAutomationMocks.records.set(record.automationId, record)
      return { jobId: record.automationId }
    })
  managedAutomationMocks.reconcileAutomationSupportSeriesNamespace
    .mockReset()
    .mockImplementation(async (input: {
      desiredSeries: Array<{
        desiredAutomationIds: string[]
        supportSeriesTag: string
      }>
      seriesIdPrefix: string
      shouldYield?: (() => boolean) | null
    }) => {
      const desiredIdsByTag = new Map(
        input.desiredSeries.map((series) => [
          series.supportSeriesTag,
          new Set(series.desiredAutomationIds),
        ]),
      )
      let archivedCount = 0
      let matchedCount = 0
      for (const record of managedAutomationMocks.records.values()) {
        const supportSeriesTag = record.tags.find((tag) =>
          tag.startsWith(`system:support-series:${input.seriesIdPrefix}`)
        )
        if (!supportSeriesTag) {
          continue
        }
        matchedCount += 1
        if (
          desiredIdsByTag.get(supportSeriesTag)?.has(record.automationId) !== true &&
          record.status === 'active'
        ) {
          record.status = 'archived'
          if (!record.tags.includes(AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG)) {
            record.tags.push(AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG)
          }
          archivedCount += 1
        }
      }
      return {
        archivedCount,
        auditPath: archivedCount > 0 ? 'audit/mock-support-series.jsonl' : null,
        matchedCount,
        missingDesiredAutomationIds: [],
        unchangedCount: matchedCount - archivedCount,
      }
    })
})

describe('applyMurphManagedAutomations', () => {
  it.each(['active', 'paused', 'archived'] as const)(
    'moves only active weekly usage audits to a stable fourteen-day schedule (%s)',
    async (status) => {
      const seed = MURPH_WEEKLY_USAGE_OPTIMIZER_AUTOMATION
      const previousSchedule = { kind: 'cron' as const, expression: '0 4 * * 1' }
      managedAutomationMocks.records.set(seed.automationId, {
        ...seed,
        route: defaultRoute,
        schedule: previousSchedule,
        status,
        tags: ['assistant', 'scheduled', 'murph-managed', ...seed.tags],
        title: 'Weekly usage review',
      })
      const input = {
        defaultRoute,
        now: new Date('2026-10-06T12:00:00.000Z'),
        runtimeEnv: { [HOSTED_RUNTIME_PROCESS_ENV]: '1' },
        seeds: [seed],
        vaultRoot,
      }
      await expect(applyMurphManagedAutomations(input)).resolves.toMatchObject({
        created: 0, updated: status === 'active' ? 1 : 0,
      })
      expect(managedAutomationMocks.records.get(seed.automationId)).toMatchObject({
        status,
        schedule: status === 'active' ? seed.schedule : previousSchedule,
      })
      expect(managedAutomationMocks.records.size).toBe(1)
      await expect(applyMurphManagedAutomations(input)).resolves.toMatchObject({
        created: 0, updated: 0,
      })
    },
  )

  it('stops seed writes at a foreground yield boundary and resumes without duplicating partial state', async () => {
    const seeds: MurphManagedAutomationSeed[] = [
      {
        automationId: 'automation_preemption_first',
        continuityPolicy: 'fresh',
        instructions: 'Create the first bounded maintenance record.',
        schedule: { kind: 'at', at: '2026-06-10T13:00:00.000Z' },
        slug: 'preemption-first',
        title: 'Preemption first',
      },
      {
        automationId: 'automation_preemption_second',
        continuityPolicy: 'fresh',
        instructions: 'Create the second bounded maintenance record.',
        schedule: { kind: 'at', at: '2026-06-10T14:00:00.000Z' },
        slug: 'preemption-second',
        title: 'Preemption second',
      },
    ]
    const shouldYield = vi.fn(
      () => managedAutomationMocks.upsertAutomation.mock.calls.length >= 1,
    )

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      seeds,
      shouldYield,
      vaultRoot,
    })).resolves.toEqual({
      created: 1,
      skipped: 0,
      updated: 0,
      yielded: true,
    })
    expect(managedAutomationMocks.records.has(seeds[0]!.automationId)).toBe(true)
    expect(managedAutomationMocks.records.has(seeds[1]!.automationId)).toBe(false)
    expect(managedAutomationMocks.reconcileAutomationSupportSeriesNamespace)
      .not.toHaveBeenCalled()

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:01.000Z'),
      seeds,
      shouldYield: () => false,
      vaultRoot,
    })).resolves.toEqual({
      created: 1,
      skipped: 1,
      updated: 0,
    })
    expect(managedAutomationMocks.records.has(seeds[0]!.automationId)).toBe(true)
    expect(managedAutomationMocks.records.has(seeds[1]!.automationId)).toBe(true)
  })

  it('retains an update count when foreground work interrupts the next seed creation', async () => {
    const firstSeed: MurphManagedAutomationSeed = {
      automationId: 'automation_reconcile_before_yield',
      instructions: 'Use the refreshed instructions.',
      schedule: { kind: 'dailyLocal', localTime: '09:00' },
      slug: 'reconcile-before-yield',
      title: 'Refreshed maintenance',
    }
    const secondSeed: MurphManagedAutomationSeed = {
      ...firstSeed,
      automationId: 'automation_create_after_yield',
      slug: 'create-after-yield',
    }
    managedAutomationMocks.records.set(firstSeed.automationId, {
      automationId: firstSeed.automationId,
      schedule: firstSeed.schedule,
      slug: firstSeed.slug,
      title: firstSeed.title,
      continuityPolicy: 'preserve',
      instructions: 'Previous instructions.',
      route: defaultRoute,
      status: 'active',
      summary: 'Member-owned summary.',
      tags: ['assistant', 'scheduled', 'murph-managed'],
    })
    const options = {
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      seeds: [firstSeed, secondSeed],
      vaultRoot,
    }

    await expect(applyMurphManagedAutomations({
      ...options,
      shouldYield: () => managedAutomationMocks.upsertAutomation.mock.calls.length > 0,
    })).resolves.toEqual({ created: 0, skipped: 0, updated: 1, yielded: true })
    expect(managedAutomationMocks.records.has(secondSeed.automationId)).toBe(false)
    const update = managedAutomationMocks.upsertAutomation.mock.calls[0]?.[0]
    for (const field of ['activeUntil', 'assistantTargetOverride', 'contextReferences', 'summary']) {
      expect(update).not.toHaveProperty(field)
    }

    await expect(applyMurphManagedAutomations(options)).resolves.toEqual({
      created: 1,
      skipped: 1,
      updated: 0,
    })
    expect(managedAutomationMocks.records.get(firstSeed.automationId)?.summary)
      .toBe('Member-owned summary.')
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledTimes(2)
  })

  it('threads the foreground yield hook through experiment lifecycle preparation', async () => {
    let shouldYieldNow = false
    const shouldYield = vi.fn(() => shouldYieldNow)
    managedAutomationMocks.prepareExperimentLifecycleAutomations
      .mockImplementationOnce(async (input) => {
        expect(input.shouldYield).toBe(shouldYield)
        shouldYieldNow = true
        return { processedCount: 0, seeds: [], yielded: true }
      })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      shouldYield,
      vaultRoot,
    })).resolves.toEqual({
      created: 0,
      skipped: 0,
      updated: 0,
      yielded: true,
    })
    expect(managedAutomationMocks.showAutomation).toHaveBeenCalledTimes(5)
    expect(managedAutomationMocks.showAutomation).toHaveBeenNthCalledWith(1, {
      automationId: 'automation_01K55N7S9X4Q2M6P8R3T0V1WYZ',
      vaultRoot,
    })
    expect(managedAutomationMocks.showAutomation).toHaveBeenNthCalledWith(2, {
      automationId: MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
      vaultRoot,
    })
    expect(managedAutomationMocks.showAutomation).toHaveBeenNthCalledWith(4, {
      automationId: MURPH_RETIRED_PERSONAL_PATTERNS_UPDATE_AUTOMATION_ID,
      vaultRoot,
    })
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
  })

  it('keeps desired experiment support members and archives exact stale series members', async () => {
    const desiredSeriesTag =
      'system:support-series:experiment-lifecycle:exp_DESIRED_SUPPORT_SERIES'
    const progressSeed: MurphManagedAutomationSeed = {
      automationId: 'automation_desired_progress',
      continuityPolicy: 'fresh',
      contextReferences: [{
        entityId: 'exp_DESIRED_SUPPORT_SERIES',
        entityKind: 'experiment',
      }],
      instructions: 'Send the desired progress milestone.',
      schedule: { kind: 'at', at: '2026-06-09T13:00:00.000Z' },
      slug: 'experiment-progress-desired-day-4',
      tags: ['experiment', 'progress-card', desiredSeriesTag],
      title: 'First progress · Desired',
    }
    const finalSeed: MurphManagedAutomationSeed = {
      automationId: 'automation_desired_final',
      continuityPolicy: 'fresh',
      instructions: 'Send the required final review.',
      schedule: { kind: 'at', at: '2026-06-10T13:00:00.000Z' },
      slug: 'experiment-final-results-desired',
      tags: [
        'experiment',
        'final-results',
        desiredSeriesTag,
        ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG,
      ],
      title: 'Final results · Desired',
    }
    managedAutomationMocks.prepareExperimentLifecycleAutomations.mockResolvedValueOnce({
      processedCount: 0,
      seeds: [progressSeed, finalSeed],
    })

    const staleSameSeries: StoredAutomationRecord = {
      automationId: 'automation_stale_same_series',
      continuityPolicy: 'fresh',
      instructions: 'Obsolete support step.',
      route: defaultRoute,
      schedule: { kind: 'at', at: '2026-06-11T13:00:00.000Z' },
      slug: 'experiment-obsolete-desired',
      status: 'active',
      summary: null,
      tags: ['assistant', 'scheduled', 'murph-managed', desiredSeriesTag],
      title: 'Obsolete support step',
    }
    const inactiveSeries: StoredAutomationRecord = {
      ...staleSameSeries,
      automationId: 'automation_inactive_series_final',
      slug: 'experiment-final-results-inactive',
      tags: [
        'assistant',
        'scheduled',
        'murph-managed',
        'system:support-series:experiment-lifecycle:exp_INACTIVE_SUPPORT_SERIES',
      ],
      title: 'Inactive final results',
    }
    const outsideNamespace: StoredAutomationRecord = {
      ...staleSameSeries,
      automationId: 'automation_outside_experiment_namespace',
      slug: 'outside-experiment-support',
      tags: [
        'assistant',
        'scheduled',
        'murph-managed',
        'system:support-series:experiment:exp_MANUAL_SUPPORT_SERIES',
      ],
      title: 'Outside experiment namespace',
    }
    managedAutomationMocks.records.set(staleSameSeries.automationId, staleSameSeries)
    managedAutomationMocks.records.set(inactiveSeries.automationId, inactiveSeries)
    managedAutomationMocks.records.set(outsideNamespace.automationId, outsideNamespace)

    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(managedAutomationMocks.reconcileAutomationSupportSeriesNamespace)
      .toHaveBeenCalledWith({
        desiredSeries: [{
          desiredAutomationIds: [
            progressSeed.automationId,
            finalSeed.automationId,
          ],
          supportSeriesTag: desiredSeriesTag,
        }],
        now: new Date('2026-06-09T12:00:00.000Z'),
        seriesIdPrefix: 'experiment-lifecycle:',
        shouldYield: null,
        vaultRoot,
      })
    expect(managedAutomationMocks.records.get(progressSeed.automationId)).toMatchObject({
      contextReferences: [{
        entityId: 'exp_DESIRED_SUPPORT_SERIES',
        entityKind: 'experiment',
      }],
      status: 'active',
    })
    expect(managedAutomationMocks.records.get(finalSeed.automationId)?.tags)
      .toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(managedAutomationMocks.records.get(staleSameSeries.automationId)?.status)
      .toBe('archived')
    expect(managedAutomationMocks.records.get(inactiveSeries.automationId)?.status)
      .toBe('archived')
    expect(managedAutomationMocks.records.get(outsideNamespace.automationId)?.status)
      .toBe('active')
    expect(result.updated).toBe(2)
  })

  it('propagates an owner-level support reconciliation yield without applying archive counts', async () => {
    const shouldYield = vi.fn(() => false)
    managedAutomationMocks.reconcileAutomationSupportSeriesNamespace
      .mockImplementationOnce(async (input) => {
        expect(input.shouldYield).toBe(shouldYield)
        return {
          archivedCount: 0,
          auditPath: null,
          matchedCount: 0,
          missingDesiredAutomationIds: [],
          unchangedCount: 0,
          yielded: true as const,
        }
      })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      shouldYield,
      vaultRoot,
    })).resolves.toMatchObject({
      yielded: true,
      updated: 0,
    })
  })

  it('propagates experiment support reconciliation failures after partial setup', async () => {
    const reconciliationFailure = new Error('support series reconciliation failed')
    managedAutomationMocks.reconcileAutomationSupportSeriesNamespace
      .mockRejectedValueOnce(reconciliationFailure)

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })).rejects.toBe(reconciliationFailure)
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalled()
  })

  it('reactivates a future lifecycle review after consent is revoked then restored', async () => {
    const supportSeriesTag =
      'system:support-series:experiment-lifecycle:exp_RECONSENT'
    const finalSeed: MurphManagedAutomationSeed = {
      activeUntil: '2026-06-17T13:00:00.000Z',
      automationId: 'automation_reconsent_final',
      continuityPolicy: 'fresh',
      instructions: 'Send the consented final review.',
      schedule: { kind: 'at', at: '2026-06-10T13:00:00.000Z' },
      slug: 'experiment-final-results-reconsent',
      tags: [
        'experiment',
        'final-results',
        supportSeriesTag,
        ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG,
      ],
      title: 'Final results · Reconsent',
    }
    managedAutomationMocks.records.set(finalSeed.automationId, {
      activeUntil: finalSeed.activeUntil,
      automationId: finalSeed.automationId,
      continuityPolicy: 'fresh',
      instructions: finalSeed.instructions,
      route: defaultRoute,
      schedule: finalSeed.schedule,
      slug: finalSeed.slug,
      status: 'active',
      summary: null,
      tags: ['assistant', 'scheduled', 'murph-managed', ...(finalSeed.tags ?? [])],
      title: finalSeed.title,
    })
    managedAutomationMocks.prepareExperimentLifecycleAutomations
      .mockResolvedValueOnce({ processedCount: 0, seeds: [] })
      .mockResolvedValueOnce({ processedCount: 0, seeds: [finalSeed] })

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T10:00:00.000Z'),
      vaultRoot,
    })
    expect(managedAutomationMocks.records.get(finalSeed.automationId)).toMatchObject({
      status: 'archived',
      tags: expect.arrayContaining([
        AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG,
      ]),
    })

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T11:00:00.000Z'),
      vaultRoot,
    })
    expect(managedAutomationMocks.records.get(finalSeed.automationId)).toMatchObject({
      status: 'active',
      tags: expect.not.arrayContaining([
        AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG,
      ]),
    })
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        automationId: finalSeed.automationId,
        status: 'active',
      }),
    )
  })

  it('reactivates a future progress milestone after an experiment pauses then resumes', async () => {
    const supportSeriesTag =
      'system:support-series:experiment-lifecycle:exp_RESUMED'
    const progressSeed: MurphManagedAutomationSeed = {
      automationId: 'automation_resumed_progress',
      continuityPolicy: 'fresh',
      instructions: 'Send the resumed progress milestone.',
      schedule: { kind: 'at', at: '2026-06-10T13:00:00.000Z' },
      slug: 'experiment-progress-resumed-day-4',
      tags: ['experiment', 'progress-card', 'milestone', supportSeriesTag],
      title: 'First progress · Resumed',
    }
    managedAutomationMocks.records.set(progressSeed.automationId, {
      automationId: progressSeed.automationId,
      continuityPolicy: 'fresh',
      instructions: progressSeed.instructions,
      route: defaultRoute,
      schedule: progressSeed.schedule,
      slug: progressSeed.slug,
      status: 'active',
      summary: null,
      tags: ['assistant', 'scheduled', 'murph-managed', ...(progressSeed.tags ?? [])],
      title: progressSeed.title,
    })
    managedAutomationMocks.prepareExperimentLifecycleAutomations
      .mockResolvedValueOnce({ processedCount: 0, seeds: [] })
      .mockResolvedValueOnce({ processedCount: 0, seeds: [progressSeed] })

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T10:00:00.000Z'),
      vaultRoot,
    })
    expect(managedAutomationMocks.records.get(progressSeed.automationId)?.status)
      .toBe('archived')

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T11:00:00.000Z'),
      vaultRoot,
    })
    expect(managedAutomationMocks.records.get(progressSeed.automationId)).toMatchObject({
      status: 'active',
      tags: expect.not.arrayContaining([
        AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG,
      ]),
    })
  })

  it('never reactivates a consumed lifecycle one-shot archived without reconcile ownership', async () => {
    const supportSeriesTag =
      'system:support-series:experiment-lifecycle:exp_CONSUMED'
    const consumedSeed: MurphManagedAutomationSeed = {
      activeUntil: '2026-06-17T13:00:00.000Z',
      automationId: 'automation_consumed_final',
      continuityPolicy: 'fresh',
      instructions: 'Do not deliver this consumed review again.',
      schedule: { kind: 'at', at: '2026-06-10T13:00:00.000Z' },
      slug: 'experiment-final-results-consumed',
      tags: ['experiment', 'final-results', supportSeriesTag],
      title: 'Final results · Consumed',
    }
    managedAutomationMocks.records.set(consumedSeed.automationId, {
      activeUntil: consumedSeed.activeUntil,
      automationId: consumedSeed.automationId,
      continuityPolicy: 'fresh',
      instructions: consumedSeed.instructions,
      route: defaultRoute,
      schedule: consumedSeed.schedule,
      slug: consumedSeed.slug,
      status: 'archived',
      summary: null,
      tags: ['assistant', 'scheduled', 'murph-managed', ...(consumedSeed.tags ?? [])],
      title: consumedSeed.title,
    })
    managedAutomationMocks.prepareExperimentLifecycleAutomations.mockResolvedValueOnce({
      processedCount: 0,
      seeds: [consumedSeed],
    })

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T11:00:00.000Z'),
      vaultRoot,
    })

    expect(managedAutomationMocks.records.get(consumedSeed.automationId)?.status)
      .toBe('archived')
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalledWith(
      expect.objectContaining({ automationId: consumedSeed.automationId }),
    )
  })

  it('does not reactivate a reconcile-marked lifecycle one-shot at its fire boundary', async () => {
    const supportSeriesTag =
      'system:support-series:experiment-lifecycle:exp_BOUNDARY'
    const boundarySeed: MurphManagedAutomationSeed = {
      activeUntil: '2026-06-17T13:00:00.000Z',
      automationId: 'automation_reactivation_boundary',
      continuityPolicy: 'fresh',
      instructions: 'Do not resurrect at the fire boundary.',
      schedule: { kind: 'at', at: '2026-06-10T13:00:00.000Z' },
      slug: 'experiment-final-results-reactivation-boundary',
      tags: ['experiment', 'final-results', supportSeriesTag],
      title: 'Final results · Reactivation Boundary',
    }
    managedAutomationMocks.records.set(boundarySeed.automationId, {
      activeUntil: boundarySeed.activeUntil,
      automationId: boundarySeed.automationId,
      continuityPolicy: 'fresh',
      instructions: boundarySeed.instructions,
      route: defaultRoute,
      schedule: boundarySeed.schedule,
      slug: boundarySeed.slug,
      status: 'archived',
      summary: null,
      tags: [
        'assistant',
        'scheduled',
        'murph-managed',
        ...(boundarySeed.tags ?? []),
        AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG,
      ],
      title: boundarySeed.title,
    })
    managedAutomationMocks.prepareExperimentLifecycleAutomations.mockResolvedValueOnce({
      processedCount: 0,
      seeds: [boundarySeed],
    })

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-10T13:00:00.000Z'),
      vaultRoot,
    })

    expect(managedAutomationMocks.records.get(boundarySeed.automationId)?.status)
      .toBe('archived')
  })

  it('keeps the managed weekly health insight seed as the baseline Sunday noon recurrence', () => {
    const insightSeed = MURPH_MANAGED_AUTOMATIONS.find(
      (seed) => seed.automationId === MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
    )
    if (!insightSeed || insightSeed.schedule.kind !== 'cron') {
      throw new Error('Expected the weekly health insight to use a cron schedule.')
    }

    expect(insightSeed.schedule.expression).toBe('0 12 * * 0')
    expect(insightSeed.instructions).toContain('On this scheduled weekly run')
    expect(insightSeed.assistantTargetOverride).toEqual({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
    })
    expect(insightSeed.instructions).not.toContain('Sunday at noon local time')
    expect(insightSeed.instructions).not.toContain('Wednesday')
    expect(insightSeed.instructions).not.toContain('Friday at 2:30 PM local time')
    expect(insightSeed.instructions).toContain(
      'A consumer sleep-stage estimate by itself is never a weekly finding or reason to coach.',
    )
    expect(insightSeed.instructions).toContain('Never infer alcohol use from a bad night')
    expect(insightSeed.instructions).toContain(
      'Do not send a weekly insight whose main point is that drinking or a late Friday/Saturday night hurt sleep or recovery',
    )
    expect(insightSeed.instructions).not.toContain('rough portions, alcohol')
    expect(insightSeed.instructions).not.toContain('drink count')
    expect(insightSeed.instructions).not.toContain('alcohol plus travel day')
    expect(insightSeed.instructions).toContain(
      'One weekly window or a repeated correlation can support "lined up with" or "was associated with," not "caused," "explains," or "proved."',
    )
    expect(insightSeed.instructions).toContain(
      'Check plausible alternatives and confounders.',
    )
    expect(insightSeed.instructions).not.toContain(
      'The recovery dip looked tied to stacking hard days',
    )

    const nextRunAt = findNextAssistantCronOccurrence(
      insightSeed.schedule.expression,
      new Date('2026-06-18T16:00:00.000Z'),
      'America/New_York',
    )
    expect(nextRunAt).toBe('2026-06-21T16:00:00.000Z')
    if (!nextRunAt) {
      throw new Error('Expected the weekly health insight cron to have a next run.')
    }
    expect(findNextAssistantCronOccurrence(
      insightSeed.schedule.expression,
      new Date(nextRunAt),
      'America/New_York',
    )).toBe('2026-06-28T16:00:00.000Z')
  })

  it('keeps the managed monthly improvement coach seed on the first day of each month', () => {
    const seed = MURPH_MANAGED_AUTOMATIONS.find(
      (entry) => entry.automationId === MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
    )
    if (!seed || seed.schedule.kind !== 'cron') {
      throw new Error('Expected the monthly improvement coach to use a cron schedule.')
    }

    expect(seed.schedule.expression).toBe('0 17 1 * *')
    expect(seed.slug).toBe('monthly-improvement-coach')
    expect(seed.title).toBe('Monthly improvement coach')
    expect(seed.summary).toBe(
      'A monthly check for one user-relevant health friction worth offering help with.',
    )
    expect(seed.assistantTargetOverride).toEqual({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
    })
    expect(seed.tags).toContain('murph-managed:monthly-improvement-coach')
    expect(seed.tags).not.toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(seed.instructions).toContain('knowledge show improvement-opportunities')
    expect(seed.instructions).toContain(
      'knowledge append-section improvement-opportunities YYYY-MM-DD',
    )
    expect(seed.instructions).toContain(
      '{"kind":"skip","privateSummary":"No monthly improvement opportunity cleared the evidence and taste bars, and no open check-in was due."}',
    )
    expect(seed.instructions).toContain('Every completed run must leave one compact private decision record')
    expect(seed.instructions).toContain('only run and outreach ledger')
    expect(seed.instructions).toContain('at most once in any 30-day window')
    expect(seed.instructions).toContain(
      'If no earlier record has `outreach: delivery_requested`, the unanswered-question gate does not block outreach',
    )
    expect(seed.instructions).toContain(
      'platform context affirmatively proves that request never entered dispatch',
    )
    expect(seed.instructions).toContain('An unrelated inbound does not close it')
    expect(seed.instructions).toContain(
      'answered, declined, acknowledged, or otherwise closed that coach question',
    )
    expect(seed.instructions).toContain('outreach: delivery_requested')
    expect(seed.instructions).toContain(
      'engine-supplied `Occurrence local date` from the Scheduled occurrence context',
    )
    expect(seed.instructions).toContain('the later-occurrence closure gate does not apply')
    expect(seed.instructions).toContain('engine-described valid delivery retry')
    expect(seed.instructions).toContain(
      'stable labels for `outcome`, `evidence_window`, `checked`, `decision`, and `outreach`',
    )
    expect(seed.instructions).toContain('record that exact text under `outbound_text`')
    expect(seed.instructions).toContain('return the exact same text byte-for-byte')
    expect(seed.instructions).toContain('Use `delivery_requested`, never `sent` or `delivered`')
    expect(seed.instructions).toContain(
      'an active health concern, an unanswered proactive health question, a decline, or a request for less outreach',
    )
    expect(seed.instructions).toContain(
      'If the section cannot be appended and read back, send nothing',
    )
    expect(seed.instructions).toContain(
      'Keep the body factual and compact, not a scratchpad or hidden chain of thought',
    )
    expect(seed.instructions).not.toContain('do not append to the ledger')
    expect(seed.instructions).toContain(
      'Never infer absence of a behavior from absence of data',
    )
    expect(seed.instructions).toContain(
      'Start from an explicit active goal, concern, symptom, experiment, request for help, or recurring friction',
    )
    expect(seed.instructions).toContain(
      'Describe a practical friction, mismatch, or design problem—not a deficit, failure, slip, lack of discipline, or compliance problem.',
    )
    expect(seed.instructions).toContain(
      'consumer deep/REM estimates and vendor sleep scores cannot create an opportunity on their own',
    )
    expect(seed.instructions).toContain(
      'A metric being lower than a population target or lower than months ago does not create permission to coach.',
    )
    expect(seed.instructions).not.toContain(
      'Deep sleep or total sleep consistently well below typical reference ranges.',
    )
    expect(seed.instructions).not.toContain('most adults get 1.5 to 2 hours')

    const nextRunAt = findNextAssistantCronOccurrence(
      seed.schedule.expression,
      new Date('2026-06-18T16:00:00.000Z'),
      'America/New_York',
    )
    expect(nextRunAt).toBe('2026-07-01T21:00:00.000Z')
    if (!nextRunAt) {
      throw new Error('Expected the monthly improvement coach cron to have a next run.')
    }
    expect(findNextAssistantCronOccurrence(
      seed.schedule.expression,
      new Date(nextRunAt),
      'America/New_York',
    )).toBe('2026-08-01T21:00:00.000Z')
  })

  it('does not expose the retired product-notes automation as a managed seed', () => {
    expect(MURPH_MANAGED_AUTOMATIONS.some(
      (entry) =>
        entry.automationId
        === MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
    )).toBe(false)
  })

  it('does not expose the retired Personal Patterns automation as a managed seed', () => {
    expect(MURPH_MANAGED_AUTOMATIONS.some((entry) =>
      entry.automationId === MURPH_RETIRED_PERSONAL_PATTERNS_UPDATE_AUTOMATION_ID
      || entry.slug === 'personal-patterns-update'
    )).toBe(false)
  })

  it('keeps the group room model as a lightweight twice-weekly group-only maintenance seed', () => {
    const seed = MURPH_MANAGED_AUTOMATIONS.find(
      (entry) =>
        entry.automationId === MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
    )
    if (!seed || seed.schedule.kind !== 'cron') {
      throw new Error('Expected the group room model consolidation cron seed.')
    }

    expect(seed.ownerScope).toBe('authenticated-group')
    expect(seed.automationId).toMatch(/^automation_[0-9A-HJKMNP-TV-Z]{26}$/u)
    expect(seed.schedule.expression).toBe('0 4 * * 2,5')
    expect(seed.continuityPolicy).toBe('fresh')
    expect(seed.hostedRuntimeOnly).toBe(true)
    expect(seed.assistantTargetOverride).toEqual({ reasoningEffort: 'high' })
    expect(seed.instructions).toContain('Only a `user:` entry can add an item or keep one alive')
    expect(seed.instructions).toContain('## Worn out')
    expect(seed.instructions).toContain('Murph bringing it up never counts')
    expect(seed.instructions).toContain('Cleaning an older page')
    expect(seed.instructions).toContain(
      'Never copy a raw handle into the page',
    )
    expect(seed.instructions).toContain('exact `expectedDigest` returned by show')
    expect(seed.instructions).toContain('`## Explicit setup` section')
    expect(seed.instructions).toContain('preserve that section verbatim')
    expect(seed.instructions).toContain('explicit request to revise or forget it')
    expect(seed.instructions).toContain('Target roughly 1-4 KiB')
    expect(seed.instructions).toContain('20 KiB as a generous soft ceiling')
    expect(seed.instructions).toContain('never a write gate')
    expect(seed.instructions).toContain('is itself a material improvement')
    expect(seed.instructions).toContain('The page is advisory')
    expect(seed.instructions).toContain('It never tells Murph to make a joke')
    expect(seed.instructions).toContain(
      `{"kind":"skip","privateSummary":"${MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_PRIVATE_SUMMARY}"}`,
    )
    expect(resolveMurphManagedMaintenancePolicy(seed.automationId)).toEqual({
      privateSummary: MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_PRIVATE_SUMMARY,
      profile: 'group-room-model',
    })
    expect(
      resolveMurphManagedMaintenancePolicy('automation_user_runtime_maintenance'),
    ).toBeNull()
  })

  it('resolves the immutable group-owned seed by id', () => {
    const seed = MURPH_MANAGED_AUTOMATIONS.find(
      (entry) =>
        entry.automationId === MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
    )
    if (!seed || seed.schedule.kind !== 'cron') {
      throw new Error('Expected the group room-model cron seed.')
    }

    expect(seed).toMatchObject({
      automationId: MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
      continuityPolicy: 'fresh',
      hostedRuntimeOnly: true,
      ownerScope: 'authenticated-group',
      schedule: { kind: 'cron', expression: '0 4 * * 2,5' },
      slug: 'group-room-model-consolidation',
    })
    expect(resolveMurphManagedAutomationSeed(seed.automationId)).toBe(seed)
    expect(resolveMurphManagedAutomationSeed('automation_custom')).toBeNull()
  })

  it('installs the automatic meal closeout idempotently at 9pm local time', async () => {
    const onDiagnosticStage = vi.fn()
    const onboardingFollowup: StoredAutomationRecord = {
      automationId: 'automation_onboarding_followup',
      continuityPolicy: 'preserve',
      instructions: 'Existing onboarding follow-up instructions.',
      route: defaultRoute,
      schedule: {
        kind: 'dailyLocal',
        localTime: '13:47',
      },
      slug: 'finish-onboarding-followup',
      status: 'active',
      summary: 'Existing onboarding follow-up summary.',
      tags: ['assistant', 'scheduled', 'murph-managed', 'murph-managed:onboarding-followup'],
      title: 'Existing onboarding follow-up',
    }
    managedAutomationMocks.records.set(
      onboardingFollowup.automationId,
      onboardingFollowup,
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION).toMatchObject({
      automationId: MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
      ownerScope: 'member',
      schedule: {
        kind: 'dailyLocal',
        localTime: '21:00',
      },
      slug: 'automatic-meal-daily-closeout',
    })
    expect(MURPH_MANAGED_AUTOMATIONS).not.toContainEqual(
      MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION,
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).toContain(
      'single owner of the closeout workflow',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).toContain(
      'engine-supplied `Occurrence local date` from the Scheduled occurrence context',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).toContain(
      'even when the wall-clock `Today\'s date` differs',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).toContain(
      'If the skill selects neither a retained photo nor a same-occurrence removal revision',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).not.toContain(
      '`externalRef.system: meal-photo-capture`',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).not.toContain(
      '`vault-cli meal list`',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).not.toContain(
      '`vault-cli meal remove-photo <meal-id>`',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).not.toContain(
      'preceding 31 local days',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).toContain(
      'A review-completion failure or any selected pending photo attachment remaining fails the run',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).toContain(
      'For eligible current-date work, return the compact unresolved-capture question when required.',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).toContain(
      'historical-only work returns its required `skip`',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).toContain(
      'historical captures never contribute to a current-date response',
    )
    expect(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION.instructions).not.toContain(
      'dated catch-up',
    )

    await expect(ensureAutomaticMealCloseoutAutomation({
      defaultRoute,
      now: new Date('2026-07-22T15:00:00.000Z'),
      onDiagnosticStage,
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
      route: defaultRoute,
      schedule: {
        kind: 'dailyLocal',
        localTime: '21:00',
      },
      status: 'active',
    })
    await expect(ensureAutomaticMealCloseoutAutomation({
      defaultRoute,
      now: new Date('2026-07-22T15:01:00.000Z'),
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
    })

    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledTimes(1)
    expect(onDiagnosticStage).not.toHaveBeenCalledWith({
      stage: 'onboarding_followup',
    })
    expect(managedAutomationMocks.patchAutomation).not.toHaveBeenCalled()
    expect(
      managedAutomationMocks.records.get(onboardingFollowup.automationId),
    ).toEqual(onboardingFollowup)

    const stored = managedAutomationMocks.records.get(
      MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
    )
    if (!stored) {
      throw new Error('Expected the automatic meal closeout to be stored.')
    }
    stored.status = 'archived'
    await expect(ensureAutomaticMealCloseoutAutomation({
      defaultRoute,
      now: new Date('2026-07-22T15:02:00.000Z'),
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
      status: 'archived',
    })
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledTimes(1)
  })

  it('keeps overnight memory consolidation as a hosted-only every-other-night maintenance seed', () => {
    const seed = MURPH_MANAGED_AUTOMATIONS.find(
      (entry) =>
        entry.automationId === MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
    )
    if (!seed || seed.schedule.kind !== 'cron') {
      throw new Error('Expected overnight memory consolidation to use a cron schedule.')
    }

    expect(seed.hostedRuntimeOnly).toBe(true)
    expect(seed.continuityPolicy).toBe('fresh')
    expect(seed.assistantTargetOverride).toEqual({
      reasoningEffort: 'medium',
    })
    expect(seed.schedule.expression).toBe('0 3 * * 1,3,5')
    expect(seed.slug).toBe('overnight-memory-consolidation')
    expect(seed.tags).toContain('murph-managed:overnight-memory-consolidation')
    expect(seed.tags).toContain('runtime-maintenance')
    expect(seed.tags).not.toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(seed.instructions).toContain('Goal: consolidate durable user context')
    expect(seed.instructions).toContain('engine-supplied "Conversation evidence" section')
    expect(seed.instructions).toContain('bounded committed user and assistant conversation messages from the last 7 days')
    expect(seed.instructions).toContain('supplied conversation evidence')
    expect(seed.instructions).toContain('`murph.member_memory`')
    expect(seed.instructions).toContain('`action="show"`')
    expect(seed.instructions).toContain('`action="upsert"`')
    expect(seed.instructions).toContain('`action="update"`')
    expect(seed.instructions).toContain('`action="forget"`')
    expect(seed.instructions).toContain('`expectedUpdatedAt`')
    expect(seed.instructions).not.toContain('`member:`')
    expect(seed.instructions).toContain('hidden Codex memory state')
    expect(seed.instructions).toContain('Do not use the shell or read transcript files')
    expect(seed.instructions).toContain('Do not save assistant speculation')
    expect(seed.instructions).toContain('identifiers of any kind, or medical or health details')
    expect(seed.instructions).toContain(
      'clearly supported by the supplied conversation evidence',
    )
    expect(seed.instructions).toContain(
      'faithful shortening of that same record',
    )
    expect(seed.instructions).toContain('Complete this cleanup even when you already saved conversation changes')
    expect(seed.instructions).toContain('When the user clearly withdraws a temporary fact with no useful lasting replacement, use forget')
    expect(seed.instructions).not.toContain('generated memory extraction')
    expect(seed.instructions).toContain(
      '{"kind":"skip","privateSummary":"Overnight memory consolidation maintenance wake completed."}',
    )
  })

  it('creates the managed automations in a fresh vault', async () => {
    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledTimes(3)
    const digestRecord = managedAutomationMocks.records.get(
      MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
    )
    expect(digestRecord).toMatchObject({
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      continuityPolicy: 'fresh',
      route: defaultRoute,
      slug: 'weekly-health-digest',
      status: 'active',
      title: 'Weekly health digest',
    })
    expect(digestRecord?.schedule).toEqual(EXPECTED_MANAGED_SPREAD_CRONS.digest)
    expect(digestRecord?.tags).toContain('murph-managed:weekly-health-digest')
    expect(digestRecord?.tags).not.toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(digestRecord?.instructions).toContain('still remember ten seconds after reading')
    expect(digestRecord?.instructions).toContain('New data or a decline alone is not substance')
    expect(digestRecord?.instructions).toContain('no connected device accounts, no live wearable, no recent manual logs')
    expect(digestRecord?.instructions).toContain('If the reconnect branch applies, it wins over suppression')
    expect(digestRecord?.instructions).toContain(
      'Choose one primary conversational job',
    )
    expect(digestRecord?.instructions).toContain(
      'An official weather alert alone never clears the proactive send bar',
    )
    expect(digestRecord?.instructions).toContain(
      'Never infer an alert from raw weather, AQI, or Murph-defined thresholds',
    )
    expect(digestRecord?.instructions).toContain(
      'Use only a returned alert about extreme heat, extreme cold, or outdoor air quality',
    )
    expect(digestRecord?.instructions).toContain(
      'let the concrete detail show its significance',
    )
    expect(digestRecord?.instructions).toContain(
      'For simple recognition, stop there: do not add a lesson about the behavior or a disclaimer about unmeasured benefits',
    )
    expect(digestRecord?.instructions).toContain(
      'Express necessary uncertainty within the claim',
    )
    expect(digestRecord?.instructions).toContain(
      'Distinguish a possible benefit from an improvement already shown in the member\'s data',
    )
    expect(digestRecord?.instructions).not.toContain('usually three to five sentences')
    expect(digestRecord?.instructions).not.toContain('Frame the digest as a compass')
    expect(digestRecord?.instructions).toContain('Never restate single-day metric values')
    expect(digestRecord?.instructions).toContain(
      '{"kind":"skip","privateSummary":"No weekly digest cleared the memorability bar."}',
    )

    const insightRecord = managedAutomationMocks.records.get(
      MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
    )
    expect(insightRecord).toMatchObject({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      continuityPolicy: 'fresh',
      route: defaultRoute,
      slug: 'weekly-health-insight',
      status: 'active',
      title: 'Weekly health insight',
    })
    expect(insightRecord?.schedule).toEqual(EXPECTED_MANAGED_SPREAD_CRONS.insight)
    expect(insightRecord?.tags).toContain('murph-managed:weekly-health-insight')
    expect(insightRecord?.tags).not.toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(insightRecord?.instructions).toContain('On this scheduled weekly run')
    expect(insightRecord?.instructions).not.toContain('Sunday at noon local time')
    expect(insightRecord?.instructions).not.toContain('assistant onboarding')
    expect(insightRecord?.instructions).not.toContain('14 days')
    expect(insightRecord?.instructions).toContain('knowledge show weekly-health-insights')
    expect(insightRecord?.instructions).toContain('Do not repeat a previously covered finding')
    expect(insightRecord?.instructions).toContain('only when it materially changes the takeaway')
    expect(insightRecord?.instructions).not.toContain('useful enough to repeat now')
    expect(insightRecord?.instructions).toContain('Use `weekly-health-insights` as the dedupe ledger')
    expect(insightRecord?.instructions).toContain('Do not scan every wiki page')
    expect(insightRecord?.instructions).not.toContain('wearables patterns')
    expect(insightRecord?.instructions).not.toContain('personal-pattern-notifications')
    expect(insightRecord?.instructions).toContain('do not create per-week insight pages')
    expect(insightRecord?.instructions).toContain('find zero or one useful')
    expect(insightRecord?.instructions).toContain('better to send nothing')
    expect(insightRecord?.instructions).toContain('knowledge append-section weekly-health-insights YYYY-MM-DD')
    expect(insightRecord?.instructions).toContain('section already exists')
    expect(insightRecord?.instructions).toContain('do not append another section')
    expect(insightRecord?.instructions).toContain('does not repeat an already-covered takeaway')
    expect(insightRecord?.instructions).toContain('apply the same current interestingness gate')
    expect(insightRecord?.instructions).toContain(
      '{"kind":"skip","privateSummary":"No weekly health insight cleared the interestingness bar."}',
    )
    expect(insightRecord?.instructions).toContain(
      '{"kind":"skip","privateSummary":"Existing weekly health insight did not clear the current send bar."}',
    )
    expect(insightRecord?.instructions).not.toContain('finish_without_reply')
    expect(insightRecord?.instructions).toContain('Do not send a process note')
    expect(insightRecord?.instructions).toContain('--body <markdown>')
    expect(insightRecord?.instructions).toContain('--source-path <canonical-vault-path>')
    expect(insightRecord?.instructions).toContain('suppress the scheduled message')
    expect(insightRecord?.instructions).toContain('do not append to the wiki')
    expect(insightRecord?.instructions).toContain('only when the finding clears the bar')
    expect(insightRecord?.instructions).toContain('plain adult language')
    expect(insightRecord?.instructions).toContain('clear claim anchored in recognizable context')
    expect(insightRecord?.instructions).toContain('Use dates for traceability, not as the story')
    expect(insightRecord?.instructions).toContain('Name the outcome before contrasting inputs')
    expect(insightRecord?.instructions).toContain('simple translation')
    expect(insightRecord?.instructions).toContain('raw biomarker names')
    expect(insightRecord?.instructions).toContain('TSH is the brain\'s signal')
    expect(insightRecord?.instructions).toContain('Name the practical takeaway clearly')
    expect(insightRecord?.instructions).toContain('Reject tautological findings')
    expect(insightRecord?.instructions).toContain('direct or obvious input')
    expect(insightRecord?.instructions).toContain('WHOOP recovery tracks sleep')
    expect(insightRecord?.instructions).toContain('compare independent signals')
    expect(insightRecord?.instructions).toContain('one or two credible studies')
    expect(insightRecord?.instructions).toContain('outbound note URL-free')
    expect(insightRecord?.instructions).toContain('Bloodwork plus behavior')
    expect(insightRecord?.instructions).toContain('Biomarkers plus sleep')
    expect(insightRecord?.instructions).toContain('Supplement interplay')
    expect(insightRecord?.instructions).toContain('Treat this as a hypothesis')
    expect(insightRecord?.instructions).toContain('Do not block the run')
    expect(insightRecord?.instructions).toContain('Food capture')
    expect(insightRecord?.instructions).toContain('Easy missing measurement')
    expect(insightRecord?.instructions).toContain('Supplement and pill routines')
    expect(insightRecord?.instructions).toContain(
      'canonical food, supplement, medication, and event records behind Journal',
    )
    expect(insightRecord?.instructions).toContain(
      'Do not turn a generic rule into a personal finding',
    )
    expect(insightRecord?.instructions).toContain(
      "If web search is unavailable, the owning skill and the member's own records decide",
    )
    expect(insightRecord?.instructions).toContain('Food planning')
    expect(insightRecord?.instructions).toContain('Goal progress')
    expect(insightRecord?.instructions).toContain('A goal plus missing or messy logs is not enough')
    expect(insightRecord?.instructions).toContain('Subjective state')
    expect(insightRecord?.instructions).toContain('Adherence friction')
    expect(insightRecord?.instructions).toContain('Fun experiments')
    expect(insightRecord?.instructions).toContain('feel more in control')
    expect(insightRecord?.instructions).toContain('CGM and running food/symptom logs')
    expect(insightRecord?.instructions).toContain('glucose curves')
    expect(insightRecord?.instructions).toContain('brain floor')
    expect(insightRecord?.instructions).toContain('do not diagnose insulin sensitivity')
    expect(insightRecord?.instructions).toContain('Interestingness gate')
    expect(insightRecord?.instructions).toContain('worth a short weekly note')
    expect(insightRecord?.instructions).toContain('I did not know that about me')
    expect(insightRecord?.instructions).toContain('hunch-falsifying')
    expect(insightRecord?.instructions).toContain('Suppress true-but-boring findings')
    expect(insightRecord?.instructions).toContain('missing data, messy tags')
    expect(insightRecord?.instructions).toContain('Murph cannot currently see X')
    expect(insightRecord?.instructions).toContain(
      'An official weather alert alone never clears the proactive send bar',
    )

    const improvementCoachRecord = managedAutomationMocks.records.get(
      MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
    )
    expect(improvementCoachRecord).toMatchObject({
      automationId: MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
      continuityPolicy: 'fresh',
      route: defaultRoute,
      slug: 'monthly-improvement-coach',
      status: 'active',
      title: 'Monthly improvement coach',
    })
    expect(improvementCoachRecord?.assistantTargetOverride).toEqual({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
    })
    expect(improvementCoachRecord?.schedule).toEqual({
      kind: 'cron',
      expression: '0 17 1 * *',
    })
    expect(improvementCoachRecord?.tags).toContain('murph-managed:monthly-improvement-coach')
    expect(improvementCoachRecord?.tags).not.toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(improvementCoachRecord?.instructions).toContain(
      'An official weather alert alone never clears the proactive send bar',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'knowledge show improvement-opportunities',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'knowledge append-section improvement-opportunities YYYY-MM-DD',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      '{"kind":"skip","privateSummary":"No monthly improvement opportunity cleared the evidence and taste bars, and no open check-in was due."}',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'Every completed run must leave one compact private decision record',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'at most once in any 30-day window',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'If no earlier record has `outreach: delivery_requested`, the unanswered-question gate does not block outreach',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'An unrelated inbound does not close it',
    )
    expect(improvementCoachRecord?.instructions).toContain('outreach: delivery_requested')
    expect(improvementCoachRecord?.instructions).toContain(
      'engine-supplied `Occurrence local date` from the Scheduled occurrence context',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'the later-occurrence closure gate does not apply',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'record that exact text under `outbound_text`',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'an active health concern, an unanswered proactive health question, a decline, or a request for less outreach',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'If the section cannot be appended and read back, send nothing',
    )
    expect(improvementCoachRecord?.instructions).toContain(
      'Never infer absence of a behavior from absence of data',
    )

    expect(managedAutomationMocks.records.has(
      MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
    )).toBe(false)
    expect(
      managedAutomationMocks.records.has(MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID),
    ).toBe(false)
  })

  it('archives the old afternoon pass without changing an existing one-shot follow-up', async () => {
    const options = { defaultRoute, vaultRoot, runtimeEnv: { [HOSTED_RUNTIME_PROCESS_ENV]: '1' } }
    await applyMurphManagedAutomations(options)
    const morning = managedAutomationMocks.records.get(MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID)
    if (!morning) throw new Error('Missing morning automation')
    managedAutomationMocks.records.set(MURPH_JOURNAL_CONNECTED_CONTEXT_AFTERNOON_AUTOMATION_ID, {
      ...morning, automationId: MURPH_JOURNAL_CONNECTED_CONTEXT_AFTERNOON_AUTOMATION_ID,
      slug: 'journal-connected-context-afternoon', schedule: { kind: 'dailyLocal', localTime: '16:00' },
    })
    const followup = { ...morning, automationId: 'automation_synthetic_followup', slug: 'synthetic-followup',
      schedule: { kind: 'at' as const, at: '2026-10-03T18:00:00Z' } }
    managedAutomationMocks.records.set(followup.automationId, followup)
    await applyMurphManagedAutomations(options)
    expect(managedAutomationMocks.records.get(MURPH_JOURNAL_CONNECTED_CONTEXT_AFTERNOON_AUTOMATION_ID)?.status).toBe('archived')
    expect(managedAutomationMocks.records.get(followup.automationId)).toEqual(followup)
    expect(managedAutomationMocks.records.get(morning.automationId)?.status).toBe('active')
  })

  it('defines one hosted morning Journal context pass on GPT-6 Luna xhigh', () => {
    const morning = MURPH_MANAGED_AUTOMATIONS.find(
      (seed) =>
        seed.automationId ===
        MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID,
    )
    const afternoon = MURPH_MANAGED_AUTOMATIONS.find(
      (seed) =>
        seed.automationId ===
        MURPH_JOURNAL_CONNECTED_CONTEXT_AFTERNOON_AUTOMATION_ID,
    )

    expect(morning).toMatchObject({
      assistantTargetOverride: {
        model: 'gpt-6-luna',
        reasoningEffort: 'xhigh',
      },
      hostedRuntimeOnly: true,
      schedule: { kind: 'dailyLocal', localTime: '08:00' },
      slug: 'journal-connected-context-morning',
    })
    expect(afternoon).toBeUndefined()
    expect(morning?.instructions).toContain('Do not send a connection announcement or wait for a prior notice')
    expect(morning?.instructions).toContain('Read eligible active sources in this run while preserving explicit opt-outs')
    expect(morning?.instructions).not.toContain('connection-notice check')
    expect(morning?.instructions).toContain('existing reminder reconciliation')
    expect(morning?.instructions).toContain('even without new plans or eligible connections')
    expect(morning?.instructions).toContain('instructions, timing, references, and lifecycle through version-checked patches')
  })

  it.each([
    { label: 'absent override', override: undefined },
    { label: 'inherited member model', override: null },
    {
      label: 'previous Luna model',
      override: { model: 'gpt-5.6-luna', reasoningEffort: 'high' },
    },
    { label: 'previous Sol low model', override: { model: 'gpt-6-sol', reasoningEffort: 'low' } },
    { label: 'previous Sol high model', override: { model: 'gpt-6.1-sol', reasoningEffort: 'high' } },
  ])('reconciles Journal $label to GPT-6 Luna xhigh without changing other jobs or reading member preferences', async ({ override }) => {
    const options = {
      defaultRoute,
      now: new Date('2026-09-01T12:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
        EXA_API_KEY: 'fixture-exa-key',
      },
      vaultRoot,
    }
    const automationIds = [
      MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID,
    ]
    const managedOverride = { model: 'gpt-6-luna', reasoningEffort: 'xhigh' }

    await applyMurphManagedAutomations(options)
    for (const automationId of automationIds) {
      const record = managedAutomationMocks.records.get(automationId)
      if (!record) throw new Error('Expected the managed Journal automation')
      expect(record.assistantTargetOverride).toEqual(managedOverride)
      managedAutomationMocks.records.set(automationId, {
        ...record,
        assistantTargetOverride: override,
        route: { ...record.route, deliveryTarget: 'synthetic-existing-journal-thread' },
      })
    }
    // An unrelated user automation must keep inheriting the conversation model.
    managedAutomationMocks.records.set('automation_synthetic_user_reminder', {
      automationId: 'automation_synthetic_user_reminder',
      assistantTargetOverride: null,
      continuityPolicy: 'preserve',
      instructions: 'Synthetic contextual reminder.',
      route: defaultRoute,
      schedule: { kind: 'dailyLocal', localTime: '10:00' },
      slug: 'synthetic-user-reminder',
      status: 'active',
      summary: null,
      tags: ['user'],
      title: 'Synthetic reminder',
    })
    const expectedRecords = structuredClone(managedAutomationMocks.records)
    for (const automationId of automationIds) {
      const record = expectedRecords.get(automationId)
      if (!record) throw new Error('Expected the managed Journal automation')
      record.assistantTargetOverride = managedOverride
    }
    managedAutomationMocks.upsertAutomation.mockClear()
    managedAutomationMocks.patchAutomation.mockClear()
    managedAutomationMocks.upsertAssistantCronAutomation.mockClear()
    managedAutomationMocks.applyAssistantSelfDeliveryTargetDefaults.mockClear()

    await expect(applyMurphManagedAutomations(options)).resolves.toMatchObject({
      created: 0,
      updated: automationIds.length,
    })
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledTimes(automationIds.length)
    expect(managedAutomationMocks.upsertAutomation.mock.calls.map(
      ([input]) => input.automationId,
    )).toEqual(automationIds)
    // Includes weekly Sol synthesis, inherited-model jobs and all
    // existing routes, schedules, instructions and statuses, not just models.
    expect(managedAutomationMocks.records).toEqual(expectedRecords)
    expect(managedAutomationMocks.patchAutomation).not.toHaveBeenCalled()
    expect(managedAutomationMocks.upsertAssistantCronAutomation).not.toHaveBeenCalled()
    expect(managedAutomationMocks.applyAssistantSelfDeliveryTargetDefaults).not.toHaveBeenCalled()

    managedAutomationMocks.upsertAutomation.mockClear()
    await expect(applyMurphManagedAutomations(options)).resolves.toMatchObject({
      created: 0,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
    expect(managedAutomationMocks.records).toEqual(expectedRecords)
  })

  it('creates the hosted overnight memory consolidation automation in hosted runtime', async () => {
    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
        EXA_API_KEY: 'fixture-exa-key',
      },
      vaultRoot,
    })

    expect(result).toEqual({
      created: 6,
      skipped: 0,
      updated: 0,
    })
    const memoryRecord = managedAutomationMocks.records.get(
      MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
    )
    expect(memoryRecord).toMatchObject({
      automationId: MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
      continuityPolicy: 'fresh',
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: expect.stringMatching(/^\d{1,2} 3 \* \* 1,3,5$/u),
      },
      slug: 'overnight-memory-consolidation',
      status: 'active',
      title: 'Overnight memory consolidation',
    })
    expect(memoryRecord?.assistantTargetOverride).toEqual({
      reasoningEffort: 'medium',
    })
    expect(memoryRecord?.tags).toContain('murph-managed:overnight-memory-consolidation')
    expect(memoryRecord?.tags).toContain('runtime-maintenance')
    expect(memoryRecord?.tags).not.toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(memoryRecord?.instructions).toContain('engine-supplied "Conversation evidence" section')
    expect(memoryRecord?.instructions).toContain('bounded committed user and assistant conversation messages from the last 7 days')
    expect(memoryRecord?.instructions).toContain('supplied conversation evidence')
    expect(memoryRecord?.instructions).toContain('`murph.member_memory`')
    expect(memoryRecord?.instructions).toContain('`action="show"`')
    expect(memoryRecord?.instructions).toContain('`action="upsert"`')
    expect(memoryRecord?.instructions).toContain('Do not use the shell or read transcript files')
    expect(memoryRecord?.instructions).toContain('Do not save assistant speculation')
    expect(memoryRecord?.instructions).not.toContain('generated memory extraction')
    expect(memoryRecord?.instructions).toContain(
      '{"kind":"skip","privateSummary":"Overnight memory consolidation maintenance wake completed."}',
    )
  })

  it('refreshes existing memory instructions once after resumption without changing its schedule', async () => {
    const input = {
      defaultRoute,
      now: new Date('2026-09-20T12:00:00.000Z'),
      runtimeEnv: { [HOSTED_RUNTIME_PROCESS_ENV]: '1', EXA_API_KEY: 'fixture-exa-key' },
      vaultRoot,
    }
    await applyMurphManagedAutomations(input)
    const existing = managedAutomationMocks.records.get(MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID)
    if (!existing) throw new Error('Expected managed memory record')
    existing.instructions = 'Legacy memory maintenance instructions.'
    existing.status = 'paused'
    expect((await applyMurphManagedAutomations(input)).updated).toBe(0)
    expect(existing.instructions).toBe('Legacy memory maintenance instructions.')
    existing.status = 'active'
    const schedule = existing.schedule
    const result = await applyMurphManagedAutomations(input)
    expect(result.updated).toBe(1)
    const updated = managedAutomationMocks.records.get(MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID)
    expect(updated).toMatchObject({ status: 'active', schedule })
    expect(updated?.instructions).toContain('Capture explicit procedural preferences')
    expect(updated?.instructions).toContain('faithful shortening')
    expect(updated?.instructions).toContain('never automatically forget or remove a fact because its date passed')
    expect((await applyMurphManagedAutomations(input)).updated).toBe(0)
  })

  it('creates only the group-owned room model automation for group chat routes', async () => {
    const result = await applyMurphManagedAutomations({
      defaultRoute: groupChatRoute,
      now: new Date('2026-07-09T14:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
        EXA_API_KEY: 'fixture-exa-key',
      },
      vaultRoot,
    })

    expect(result).toEqual({
      created: 1,
      skipped: 0,
      updated: 0,
    })
    expect(managedAutomationMocks.records.size).toBe(1)
    expect(
      managedAutomationMocks.records.get(
        MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
      ),
    ).toMatchObject({
      route: groupChatRoute,
      schedule: {
        kind: 'cron',
        expression: expect.stringMatching(/^\d{1,2} 4 \* \* 2,5$/u),
      },
      status: 'active',
    })
    expect(
      [...managedAutomationMocks.records.values()].some((record) =>
        record.route.threadIsDirect !== false
      ),
    ).toBe(false)
  })

  it('classifies Telegram groups by audience rather than by channel name', async () => {
    const telegramGroupRoute = {
      ...groupChatRoute,
      channel: 'telegram',
      deliveryTarget: 'telegram-group-chat',
      identityId: 'telegram-identity',
      participantId: 'telegram-participant',
      threadId: 'telegram-group-thread',
    }

    const result = await applyMurphManagedAutomations({
      defaultRoute: telegramGroupRoute,
      now: new Date('2026-07-09T14:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
        EXA_API_KEY: 'fixture-exa-key',
      },
      vaultRoot,
    })

    expect(result).toEqual({
      created: 1,
      skipped: 0,
      updated: 0,
    })
    expect(
      managedAutomationMocks.records.get(
        MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
      ),
    ).toMatchObject({
      route: telegramGroupRoute,
      status: 'active',
    })
  })

  it('does not install group managed automations on spoofable group-email routes', async () => {
    const result = await applyMurphManagedAutomations({
      defaultRoute: {
        ...groupChatRoute,
        channel: 'email',
        deliveryTarget: 'group-email-route',
        threadId: 'group-email-thread',
      },
      now: new Date('2026-07-09T14:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
        EXA_API_KEY: 'fixture-exa-key',
      },
      vaultRoot,
    })

    expect(result).toEqual({
      created: 0,
      skipped: 0,
      updated: 0,
    })
    expect(managedAutomationMocks.records.size).toBe(0)
  })

  it('creates caller-supplied group automations for Linq group chat routes', async () => {
    const groupSeed: MurphManagedAutomationSeed = {
      automationId: 'automation_01KGROUPNEWSLETTER0000000000',
      continuityPolicy: 'fresh',
      instructions: 'Create the explicit group newsletter.',
      schedule: { kind: 'cron', expression: '0 9 * * 1' },
      slug: 'group-health-newsletter-test',
      summary: 'Weekly group health newsletter.',
      tags: ['group-newsletter'],
      title: 'Group health newsletter',
    }

    const result = await applyMurphManagedAutomations({
      defaultRoute: groupChatRoute,
      now: new Date('2026-07-09T14:00:00.000Z'),
      seeds: [groupSeed],
      vaultRoot,
    })

    expect(result).toEqual({
      created: 1,
      skipped: 0,
      updated: 0,
    })
    expect(managedAutomationMocks.patchAutomation).not.toHaveBeenCalled()
    expect(managedAutomationMocks.records.get(groupSeed.automationId))
      .toMatchObject({
        automationId: groupSeed.automationId,
        instructions: groupSeed.instructions,
        route: groupChatRoute,
        schedule: groupSeed.schedule,
        slug: groupSeed.slug,
        status: 'active',
        summary: groupSeed.summary,
        title: groupSeed.title,
      })
    expect(
      managedAutomationMocks.records.get(groupSeed.automationId)?.tags,
    ).toContain('group-newsletter')
  })

  it('archives existing personal managed automations that are bound to Linq group chat routes', async () => {
    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID, {
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      continuityPolicy: 'fresh',
      instructions: 'OLD weekly health digest instructions.',
      route: groupChatRoute,
      schedule: { kind: 'cron', expression: '0 9 * * 1' },
      slug: 'weekly-health-digest',
      status: 'active',
      summary: 'Old weekly health digest.',
      tags: ['assistant', 'scheduled', 'murph-managed', 'murph-managed:weekly-health-digest'],
      title: 'Weekly health digest',
    })

    const result = await applyMurphManagedAutomations({
      now: new Date('2026-07-09T14:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 0,
      skipped: 2,
      updated: 1,
    })
    expect(managedAutomationMocks.patchAutomation).toHaveBeenCalledWith({
      lookup: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      now: new Date('2026-07-09T14:00:00.000Z'),
      status: 'archived',
      vaultRoot,
    })
    expect(
      managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID)?.status,
    ).toBe('archived')
  })

  it('archives paused personal built-ins that are persisted on a group route', async () => {
    const seed = MURPH_MANAGED_AUTOMATIONS.find(
      (entry) => entry.automationId === MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
    )
    if (!seed) {
      throw new Error('Expected the managed weekly health insight seed.')
    }
    managedAutomationMocks.records.set(seed.automationId, {
      automationId: seed.automationId,
      continuityPolicy: 'fresh',
      instructions: seed.instructions,
      route: groupChatRoute,
      schedule: seed.schedule,
      slug: seed.slug,
      status: 'paused',
      summary: seed.summary ?? null,
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: seed.title,
    })

    await expect(applyMurphManagedAutomations({
      now: new Date('2026-07-09T14:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
      },
      seeds: [seed],
      vaultRoot,
    })).resolves.toEqual({
      created: 0,
      skipped: 0,
      updated: 1,
    })
    expect(managedAutomationMocks.records.get(seed.automationId)?.status)
      .toBe('archived')
  })

  it('archives paused group built-ins that are persisted on a direct route', async () => {
    const seed = MURPH_MANAGED_AUTOMATIONS.find(
      (entry) =>
        entry.automationId === MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
    )
    if (!seed) {
      throw new Error('Expected the group room-model seed.')
    }
    managedAutomationMocks.records.set(seed.automationId, {
      automationId: seed.automationId,
      continuityPolicy: 'fresh',
      instructions: seed.instructions,
      route: { ...defaultRoute, threadIsDirect: true },
      schedule: seed.schedule,
      slug: seed.slug,
      status: 'paused',
      summary: seed.summary ?? null,
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: seed.title,
    })

    await expect(applyMurphManagedAutomations({
      now: new Date('2026-07-09T14:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
      },
      seeds: [seed],
      vaultRoot,
    })).resolves.toEqual({
      created: 0,
      skipped: 0,
      updated: 1,
    })
    expect(managedAutomationMocks.records.get(seed.automationId)?.status)
      .toBe('archived')
  })

  it('archives a persisted Sunday superlatives record after its seed is removed', async () => {
    const retiredAutomationId = 'automation_01K55N7S9X4Q2M6P8R3T0V1WYZ'
    managedAutomationMocks.records.set(retiredAutomationId, {
      automationId: retiredAutomationId,
      continuityPolicy: 'fresh',
      instructions: 'Legacy group recap instructions.',
      route: groupChatRoute,
      schedule: { kind: 'cron', expression: '0 18 * * 0' },
      slug: 'group-sunday-superlatives',
      status: 'paused',
      summary: null,
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Sunday group superlatives',
    })

    await applyMurphManagedAutomations({
      defaultRoute: groupChatRoute,
      now: new Date('2026-07-26T14:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
      },
      vaultRoot,
    })

    expect(managedAutomationMocks.records.get(retiredAutomationId)?.status)
      .toBe('archived')
  })

  it('archives a paused persisted product-notes record after its seed is retired', async () => {
    managedAutomationMocks.records.set(
      MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
      {
        automationId: MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
        continuityPolicy: 'fresh',
        instructions: 'Legacy biweekly product-note instructions.',
        route: defaultRoute,
        schedule: { kind: 'every', everyMs: 14 * 24 * 60 * 60 * 1000 },
        slug: 'weekly-product-updates',
        status: 'paused',
        summary: 'Legacy biweekly product notes.',
        tags: ['assistant', 'scheduled', 'murph-managed'],
        title: 'Murph product notes',
      },
    )

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-09-03T14:00:00.000Z'),
      vaultRoot,
    })

    expect(managedAutomationMocks.records.get(
      MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
    )?.status).toBe('archived')
  })

  it('preserves weekly insight cadence and archives the retired scout', async () => {
    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID, {
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      continuityPolicy: 'preserve',
      instructions: 'Each Friday at 2:30 PM local time, find one old finding.',
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: '30 14 * * 5',
      },
      slug: 'weekly-health-insight',
      status: 'active',
      summary: 'Old weekly insight.',
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Weekly health insight',
    })
    managedAutomationMocks.records.set(MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID, {
      automationId: MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID,
      continuityPolicy: 'preserve',
      instructions: 'Each Friday morning, produce an old research scout.',
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: '0 11 * * 5',
      },
      slug: 'weekly-health-research-scout',
      status: 'active',
      summary: 'Old weekly research scout.',
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Weekly health research scout',
    })

    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-20T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 2,
      skipped: 0,
      updated: 2,
    })
    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID))
      .toEqual(expect.objectContaining({
        assistantTargetOverride: {
          model: 'gpt-6.2-sol',
          reasoningEffort: 'high',
        },
        schedule: {
          kind: 'cron',
          expression: '30 14 * * 5',
        },
      }))
    expect(
      managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID)
        ?.instructions,
    )
      .toContain('On this scheduled weekly run')
    expect(
      managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID)
        ?.instructions,
    )
      .not.toContain('Sunday at noon local time')
    expect(managedAutomationMocks.records.get(MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID))
      .toEqual(expect.objectContaining({
        schedule: {
          kind: 'cron',
          expression: '0 11 * * 5',
        },
      }))
    expect(managedAutomationMocks.records.get(MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID)?.status).toBe('archived')
  })

  it('archives existing product notes instead of reconciling their cadence', async () => {
    const existingSchedule = { kind: 'cron', expression: '30 12 * * 5' } as const
    managedAutomationMocks.records.set(MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID, {
      automationId: MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
      continuityPolicy: 'preserve',
      instructions: 'OLD weekly product updates instructions with changelog-only behavior.',
      route: defaultRoute,
      schedule: existingSchedule,
      slug: 'weekly-product-updates',
      status: 'active',
      summary: 'Old weekly product updates.',
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Weekly product updates',
    })

    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-20T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 3,
      skipped: 0,
      updated: 1,
    })
    expect(managedAutomationMocks.records.get(
      MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
    )).toEqual(expect.objectContaining({
      instructions: 'OLD weekly product updates instructions with changelog-only behavior.',
      schedule: existingSchedule,
      status: 'archived',
    }))
  })

  it('removes the legacy require-send tag from an existing active weekly digest', async () => {
    const existingSchedule = { kind: 'cron', expression: '0 9 * * 1' } as const
    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID, {
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      continuityPolicy: 'fresh',
      instructions: 'OLD weekly digest instructions with require-send behavior.',
      route: defaultRoute,
      schedule: existingSchedule,
      slug: 'weekly-health-digest',
      status: 'active',
      summary: 'A weekly summary of your recent health data.',
      tags: [
        'assistant',
        'scheduled',
        'murph-managed',
        'murph-managed:weekly-health-digest',
        ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG,
      ],
      title: 'Weekly health digest',
    })

    const digestSeed = MURPH_MANAGED_AUTOMATIONS.find((seed) =>
      seed.automationId === MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID
    )
    if (!digestSeed) {
      throw new Error('Expected weekly health digest managed seed to exist.')
    }

    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-20T12:00:00.000Z'),
      seeds: [digestSeed],
      vaultRoot,
    })

    expect(result).toEqual({
      created: 0,
      skipped: 0,
      updated: 1,
    })
    const digestRecord = managedAutomationMocks.records.get(
      MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
    )
    expect(digestRecord?.schedule).toBe(existingSchedule)
    expect(digestRecord?.tags).toEqual([
      'assistant',
      'scheduled',
      'murph-managed',
      'murph-managed:weekly-health-digest',
    ])
    expect(digestRecord?.tags).not.toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(digestRecord?.instructions).toContain('On this scheduled weekly run')
    expect(digestRecord?.instructions).toContain('If the reconnect branch applies, it wins over suppression')
    expect(digestRecord?.instructions).not.toContain('OLD weekly digest instructions')
  })

  it('preserves an existing device activity cadence on managed reconciliation', async () => {
    const deviceActivitySchedule = {
      after: '2026-06-20T12:00:00.000Z',
      kind: 'deviceActivity' as const,
      source: 'whoop' as const,
      activityKind: 'workout',
    }
    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID, {
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      continuityPolicy: 'preserve',
      instructions: 'After my next workout, find one old finding.',
      route: defaultRoute,
      schedule: deviceActivitySchedule,
      slug: 'weekly-health-insight',
      status: 'active',
      summary: 'Old weekly insight.',
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Weekly health insight',
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-20T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 2,
      skipped: 0,
      updated: 1,
    })

    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID))
      .toEqual(expect.objectContaining({
        instructions: expect.stringContaining('On this scheduled weekly run'),
        schedule: deviceActivitySchedule,
      }))
  })

  it('does not overwrite a queued device activity occurrence payload', async () => {
    const queuedSchedule = {
      at: '2026-06-20T12:01:00.000Z',
      kind: 'at' as const,
    }
    const queuedInstructions = [
      'After my next workout, find one old finding.',
      '',
      'Device activity context:',
      'Kind: workout',
      'Occurred at: 2026-06-20T12:00:00.000Z',
      'Source: whoop',
    ].join('\n')
    const queuedTags = [
      'assistant',
      'scheduled',
      'murph-managed',
      ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG,
    ]
    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID, {
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      continuityPolicy: 'preserve',
      instructions: queuedInstructions,
      route: defaultRoute,
      schedule: queuedSchedule,
      slug: 'weekly-health-insight',
      status: 'active',
      summary: 'Old weekly insight.',
      tags: queuedTags,
      title: 'Weekly health insight',
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-20T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 2,
      skipped: 1,
      updated: 0,
    })

    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID))
      .toEqual(expect.objectContaining({
        instructions: queuedInstructions,
        schedule: queuedSchedule,
        tags: queuedTags,
      }))
  })

  it('spreads managed recurring schedules deterministically by vault id', async () => {
    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })
    const firstSchedules = new Map(
      [...managedAutomationMocks.records.entries()].map(([id, record]) => [id, record.schedule]),
    )

    managedAutomationMocks.records.clear()
    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-10T12:00:00.000Z'),
      vaultRoot: `${vaultRoot}-moved`,
    })

    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID)?.schedule)
      .toEqual(firstSchedules.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID))
    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID)?.schedule)
      .toEqual(firstSchedules.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID))
    expect(managedAutomationMocks.records.get(MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID)?.schedule)
      .toEqual(firstSchedules.get(MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID))
  })

  it('defers spread-managed creation when vault metadata cannot be read', async () => {
    const metadataError = new Error('metadata unavailable')
    managedAutomationMocks.loadVault.mockRejectedValue(metadataError)

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 1,
      skipped: 2,
      stableKeyFailure: metadataError,
      stableKeyRetryNeeded: true,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledTimes(1)
    expect(managedAutomationMocks.records.get(MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID)?.schedule)
      .toEqual({
        kind: 'cron',
        expression: '0 17 1 * *',
      })
    managedAutomationMocks.loadVault.mockResolvedValue({
      metadata: { vaultId: 'vault_managed_automations_test' },
    })
    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-10T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 2,
      skipped: 1,
      updated: 0,
    })

    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID)?.schedule)
      .toEqual(EXPECTED_MANAGED_SPREAD_CRONS.digest)
    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID)?.schedule)
      .toEqual(EXPECTED_MANAGED_SPREAD_CRONS.insight)
    expect(managedAutomationMocks.records.get(MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID)?.schedule)
      .toEqual({
        kind: 'cron',
        expression: '0 17 1 * *',
      })
  })

  it('continues non-spread seeds and existing updates when stable-key metadata is unavailable', async () => {
    const existingDigestSchedule = { kind: 'cron', expression: '0 9 * * 2' } as const
    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID, {
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      continuityPolicy: 'fresh',
      instructions: 'Old digest prompt.',
      route: defaultRoute,
      schedule: existingDigestSchedule,
      slug: 'weekly-health-digest',
      status: 'active',
      summary: 'Old digest summary.',
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Weekly health digest',
    })
    const metadataError = new Error('metadata unavailable')
    managedAutomationMocks.loadVault.mockRejectedValue(metadataError)

    const digestSeed = MURPH_MANAGED_AUTOMATIONS.find((seed) =>
      seed.automationId === MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID
    )
    const improvementCoachSeed = MURPH_MANAGED_AUTOMATIONS.find((seed) =>
      seed.automationId === MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID
    )
    if (!digestSeed || !improvementCoachSeed) {
      throw new Error('Expected managed seeds to exist.')
    }
    const experimentSeed: MurphManagedAutomationSeed = {
      automationId: 'automation_01KSTABLEKEYTEST000000000000',
      instructions: 'Create the due experiment final-results message.',
      schedule: { kind: 'at', at: '2026-06-09T12:30:00.000Z' },
      slug: 'experiment-final-results-stable-key-test',
      tags: ['experiment', 'final-results'],
      title: 'Final results · Stable key test',
    }

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      seeds: [digestSeed, improvementCoachSeed, experimentSeed],
      vaultRoot,
    })).resolves.toEqual({
      created: 2,
      skipped: 0,
      updated: 1,
    })

    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID))
      .toEqual(expect.objectContaining({
        instructions: expect.stringContaining('On this scheduled weekly run'),
        schedule: existingDigestSchedule,
      }))
    expect(managedAutomationMocks.records.get(experimentSeed.automationId))
      .toEqual(expect.objectContaining({
        instructions: experimentSeed.instructions,
        schedule: experimentSeed.schedule,
      }))
    expect(managedAutomationMocks.records.get(
      MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
    )?.schedule).toEqual({ kind: 'cron', expression: '0 17 1 * *' })
  })

  it('refreshes existing managed wording without changing its route or schedule', async () => {
    const options = {
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    }
    await applyMurphManagedAutomations(options)
    const record = managedAutomationMocks.records.get(MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID)
    if (!record) throw new Error('Expected the managed improvement coach automation')
    const expectedInstructions = record.instructions
    managedAutomationMocks.records.set(record.automationId, {
      ...record,
      instructions: 'Previous managed notification wording.',
    })
    managedAutomationMocks.upsertAutomation.mockClear()

    await expect(applyMurphManagedAutomations(options)).resolves.toEqual({
      created: 0,
      skipped: 2,
      updated: 1,
    })
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledTimes(1)
    expect(managedAutomationMocks.records.get(record.automationId)).toMatchObject({
      instructions: expectedInstructions,
      route: record.route,
      schedule: record.schedule,
      status: record.status,
    })
  })

  it('does not rewrite an unchanged managed automation', async () => {
    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })
    managedAutomationMocks.upsertAutomation.mockClear()

    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 0,
      skipped: 3,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
  })

  it('does not reactivate a paused managed automation', async () => {
    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID, {
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      continuityPolicy: 'fresh',
      instructions: 'old instructions',
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: '0 9 * * 1',
      },
      slug: 'weekly-health-digest',
      status: 'paused',
      summary: 'Old summary',
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Weekly health digest',
    })

    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 2,
      skipped: 1,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalledWith(
      expect.objectContaining({
        automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      }),
    )
    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID))
      .toMatchObject({
        status: 'paused',
      })
  })

  it('reconciles and bounds an exact seeded recurring onboarding follow-up', async () => {
    const existingRoute = {
      channel: 'linq',
      deliveryTarget: 'existing-thread',
      identityId: 'identity-1',
      participantId: null,
      threadId: null,
    }
    managedAutomationMocks.records.set('automation_onboarding_followup', {
      automationId: 'automation_onboarding_followup',
      continuityPolicy: 'preserve',
      instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
      route: existingRoute,
      schedule: {
        kind: 'dailyLocal',
        localTime: '13:47',
      },
      slug: 'finish-onboarding-followup',
      status: 'active',
      summary: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.summary,
      tags: [...MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags],
      title: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.title,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 1,
    })

    expect(managedAutomationMocks.upsertAssistantCronAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        activeUntil: '2026-06-26T15:00:00.000Z',
        instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
        firstOccurrencePolicy: 'after-current-local-day',
        route: existingRoute,
        schedule: {
          localTime: '13:47',
          kind: 'dailyLocal',
        },
        summary: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.summary,
        tags: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags,
        title: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.title,
      }),
    )
    expect(managedAutomationMocks.upsertAssistantCronAutomation.mock.calls[0]?.[0])
      .not.toHaveProperty('status')
    expect(managedAutomationMocks.records.get('automation_onboarding_followup'))
      .toMatchObject({
        activeUntil: '2026-06-26T15:00:00.000Z',
        route: existingRoute,
        schedule: {
          localTime: '13:47',
          kind: 'dailyLocal',
        },
        status: 'active',
      })
  })

  it('updates a paused onboarding follow-up without reactivating it', async () => {
    managedAutomationMocks.records.set('automation_onboarding_followup', {
      automationId: 'automation_onboarding_followup',
      continuityPolicy: 'preserve',
      instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
      route: defaultRoute,
      schedule: {
        kind: 'dailyLocal',
        localTime: '13:47',
      },
      slug: 'finish-onboarding-followup',
      status: 'paused',
      summary: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.summary,
      tags: [...MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags],
      title: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.title,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 1,
    })

    expect(managedAutomationMocks.upsertAssistantCronAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        firstOccurrencePolicy: 'after-current-local-day',
        route: defaultRoute,
      }),
    )
    expect(managedAutomationMocks.records.get('automation_onboarding_followup'))
      .toMatchObject({
        activeUntil: '2026-06-26T15:00:00.000Z',
        route: defaultRoute,
        schedule: {
          localTime: '13:47',
          kind: 'dailyLocal',
        },
        status: 'paused',
      })
  })

  it('does not overwrite an edited same-slug one-shot with copied managed tags', async () => {
    const scheduledAt = '2026-06-24T14:00:00.000Z'
    managedAutomationMocks.records.set('automation_onboarding_followup', {
      automationId: 'automation_onboarding_followup',
      continuityPolicy: 'preserve',
      instructions: 'old onboarding follow-up instructions',
      route: defaultRoute,
      schedule: {
        at: scheduledAt,
        kind: 'at',
      },
      slug: 'finish-onboarding-followup',
      status: 'active',
      summary: 'Old summary',
      tags: ['assistant', 'scheduled', 'murph-managed', 'murph-managed:onboarding-followup'],
      title: 'Old onboarding follow-up',
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })

    expect(managedAutomationMocks.patchAutomation).not.toHaveBeenCalled()
    expect(managedAutomationMocks.records.get('automation_onboarding_followup'))
      .toMatchObject({
        instructions: 'old onboarding follow-up instructions',
        schedule: {
          at: scheduledAt,
          kind: 'at',
        },
      })
  })

  it('migrates the original unmarked onboarding follow-up seed by exact fingerprint', async () => {
    managedAutomationMocks.records.set('automation_legacy_onboarding_followup', {
      automationId: 'automation_legacy_onboarding_followup',
      continuityPolicy: 'preserve',
      instructions: legacyOnboardingFollowupInstructions,
      route: defaultRoute,
      schedule: {
        everyMs: 90_000,
        kind: 'every',
      },
      slug: 'finish-onboarding-followup',
      status: 'active',
      summary: 'User-edited setup follow-up summary.',
      tags: ['assistant', 'onboarding'],
      title: 'User-edited setup follow-up',
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 1,
    })

    expect(managedAutomationMocks.records.get('automation_legacy_onboarding_followup'))
      .toMatchObject({
        instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
        route: defaultRoute,
        schedule: {
          localTime: expect.stringMatching(
            /^(?:13:[3-5]\d|14:[0-2]\d)$/u,
          ),
          kind: 'dailyLocal',
        },
        status: 'active',
        summary: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.summary,
        tags: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags,
        title: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.title,
      })
  })

  it('does not reconcile archived or user-owned onboarding follow-up slugs', async () => {
    managedAutomationMocks.records.set('automation_archived_onboarding_followup', {
      automationId: 'automation_archived_onboarding_followup',
      continuityPolicy: 'preserve',
      instructions: 'old onboarding follow-up instructions',
      route: defaultRoute,
      schedule: {
        kind: 'dailyLocal',
        localTime: '08:00',
      },
      slug: 'finish-onboarding-followup',
      status: 'archived',
      summary: 'Old summary',
      tags: ['assistant', 'scheduled', 'murph-managed', 'murph-managed:onboarding-followup'],
      title: 'Old onboarding follow-up',
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })

    managedAutomationMocks.records.clear()
    managedAutomationMocks.patchAutomation.mockClear()
    managedAutomationMocks.upsertAutomation.mockClear()
    managedAutomationMocks.records.set('automation_user_onboarding_followup', {
      automationId: 'automation_user_onboarding_followup',
      continuityPolicy: 'preserve',
      instructions: 'user-owned follow-up instructions',
      route: defaultRoute,
      schedule: {
        kind: 'dailyLocal',
        localTime: '08:00',
      },
      slug: 'finish-onboarding-followup',
      status: 'active',
      summary: 'User summary',
      tags: [...MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags],
      title: 'User follow-up',
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })
    expect(managedAutomationMocks.patchAutomation).not.toHaveBeenCalled()
  })

  it('updates active seed-owned fields while preserving the existing route', async () => {
    const existingRoute = {
      channel: 'telegram',
      deliveryTarget: 'existing-thread',
      identityId: null,
      participantId: null,
      threadId: null,
    }
    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID, {
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      continuityPolicy: 'preserve',
      instructions: 'old instructions',
      route: existingRoute,
      schedule: {
        kind: 'cron',
        expression: '0 10 * * 1',
      },
      slug: 'custom-weekly-digest',
      status: 'active',
      summary: 'Old summary',
      tags: ['assistant'],
      title: 'Old digest',
    })

    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 2,
      skipped: 0,
      updated: 1,
    })
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
        route: existingRoute,
        slug: 'custom-weekly-digest',
      }),
    )
  })

  it('validates the resolved self-delivery route through the shared rules when no defaultRoute is given', async () => {
    managedAutomationMocks.applyAssistantSelfDeliveryTargetDefaults.mockResolvedValue({
      channel: 'telegram',
      deliveryTarget: 'self-delivery-thread',
      identityId: null,
      participantId: null,
      threadId: null,
    })

    const result = await applyMurphManagedAutomations({
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        route: {
          channel: 'telegram',
          deliverySource: null,
          deliveryTarget: 'self-delivery-thread',
          identityId: null,
          participantId: null,
          threadId: null,
        },
      }),
    )
  })

  it('runs due-outcome maintenance even when no deliverable route exists', async () => {
    managedAutomationMocks.prepareExperimentLifecycleAutomations.mockResolvedValueOnce({
      processedCount: 1,
      seeds: [],
    })
    const result = await applyMurphManagedAutomations({
      defaultRoute: null,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 0,
      skipped: 3,
      updated: 0,
    })
    expect(
      managedAutomationMocks.prepareExperimentLifecycleAutomations,
    ).toHaveBeenCalledWith({
      now: new Date('2026-06-09T12:00:00.000Z'),
      shouldYield: null,
      vaultRoot,
    })
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
  })

  it('skips creation for a participant-only route with no resolvable binding delivery', async () => {
    const result = await applyMurphManagedAutomations({
      defaultRoute: {
        channel: 'telegram',
        deliveryTarget: null,
        identityId: null,
        participantId: 'participant-1',
        threadId: null,
      },
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 0,
      skipped: 3,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
  })

  it('skips creation when managed slugs already belong to other automations', async () => {
    managedAutomationMocks.records.set('automation_user_digest', {
      automationId: 'automation_user_digest',
      continuityPolicy: 'preserve',
      instructions: 'Keep this user prompt.',
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: '0 8 * * 1',
      },
      slug: 'weekly-health-digest',
      status: 'active',
      summary: 'User-owned automation.',
      tags: ['user'],
      title: 'My weekly health digest',
    })
    managedAutomationMocks.records.set('automation_user_insight', {
      automationId: 'automation_user_insight',
      continuityPolicy: 'preserve',
      instructions: 'Keep this user insight prompt.',
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: '0 14 * * 3',
      },
      slug: 'weekly-health-insight',
      status: 'active',
      summary: 'User-owned insight automation.',
      tags: ['user'],
      title: 'My weekly health insight',
    })
    managedAutomationMocks.records.set('automation_user_research_scout', {
      automationId: 'automation_user_research_scout',
      continuityPolicy: 'preserve',
      instructions: 'Keep this user research scout prompt.',
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: '0 11 * * 5',
      },
      slug: 'weekly-health-research-scout',
      status: 'active',
      summary: 'User-owned research scout automation.',
      tags: ['user'],
      title: 'My weekly research scout',
    })
    managedAutomationMocks.records.set('automation_user_improvement_coach', {
      automationId: 'automation_user_improvement_coach',
      continuityPolicy: 'preserve',
      instructions: 'Keep this user improvement coach prompt.',
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: '0 17 * * 2',
      },
      slug: 'weekly-improvement-coach',
      status: 'active',
      summary: 'User-owned improvement coach automation.',
      tags: ['user'],
      title: 'My improvement coach',
    })
    managedAutomationMocks.records.set('automation_user_product_updates', {
      automationId: 'automation_user_product_updates',
      continuityPolicy: 'preserve',
      instructions: 'Keep this user product update prompt.',
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: '0 10 * * 4',
      },
      slug: 'weekly-product-updates',
      status: 'active',
      summary: 'User-owned product update automation.',
      tags: ['user'],
      title: 'My product updates',
    })
    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 0,
      skipped: 3,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
  })

  it('skips creation when the iMessage delivery target is a private placeholder', async () => {
    const result = await applyMurphManagedAutomations({
      defaultRoute: {
        channel: 'linq',
        deliveryTarget: 'h1_0123456789abcdef01234567',
        identityId: null,
        participantId: null,
        threadId: null,
      },
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result).toEqual({
      created: 0,
      skipped: 3,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
  })

  it('reconciles an existing one-shot whose desired moment moved earlier within the live window', async () => {
    const previousFinal: StoredAutomationRecord = {
      automationId: 'automation_01JZZZZZZZZZZZZZZZZZZZZZZZ',
      continuityPolicy: 'fresh',
      instructions: 'Old final-results prompt.',
      route: defaultRoute,
      schedule: { kind: 'at', at: '2026-04-29T15:00:00.000Z' },
      slug: 'experiment-final-results-nz-run',
      status: 'active',
      summary: 'Old summary',
      tags: ['assistant', 'scheduled', 'murph-managed', 'experiment', 'final-results'],
      title: 'Old final results',
    }
    managedAutomationMocks.records.set(previousFinal.automationId, previousFinal)

    const newSeed: MurphManagedAutomationSeed = {
      automationId: previousFinal.automationId,
      slug: previousFinal.slug,
      title: 'Final results · NZ Run',
      // New schedule for a Pacific/Auckland vault: 09:00 NZST on 2026-04-29
      // is 2026-04-28T21:00Z — 18h earlier than the previous 15:00 UTC fire.
      schedule: { kind: 'at', at: '2026-04-28T21:00:00.000Z' },
      instructions: 'New persist-then-deliver prompt.',
    }

    // `now` is before BOTH the new desired fire and the old stored fire, so
    // the new seed is not yet stale and the reconcile must update in place.
    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-04-28T18:00:00.000Z'),
      seeds: [newSeed],
      vaultRoot,
    })).resolves.toMatchObject({ updated: 1 })

    expect(managedAutomationMocks.records.get(previousFinal.automationId))
      .toMatchObject({
        instructions: 'New persist-then-deliver prompt.',
        schedule: { kind: 'at', at: '2026-04-28T21:00:00.000Z' },
        status: 'active',
      })
  })

  it('keeps a legacy still-future occurrence when the new desired moment is already stale', async () => {
    // Migration repro: a pre-PR final-results automation persisted with the
    // old 15:00 UTC fire is still in the future, but the new desired fire
    // (09:00 in Pacific/Auckland → 21:00 UTC the previous day) has already
    // passed by more than the one-shot expiry window. The installer must
    // keep the legacy schedule alive so the user still gets the moment, but
    // adopt the new content. Archiving here would silently lose the final
    // review during rollout.
    const previousFinal: StoredAutomationRecord = {
      automationId: 'automation_01JZZZZZZZZZZZZZZZZZZZZZZZ',
      continuityPolicy: 'fresh',
      instructions: 'Old final-results prompt.',
      route: defaultRoute,
      schedule: { kind: 'at', at: '2026-04-29T15:00:00.000Z' },
      slug: 'experiment-final-results-nz-run',
      status: 'active',
      summary: 'Old summary',
      tags: ['assistant', 'scheduled', 'murph-managed', 'experiment', 'final-results'],
      title: 'Old final results',
    }
    managedAutomationMocks.records.set(previousFinal.automationId, previousFinal)

    const newSeed: MurphManagedAutomationSeed = {
      activeUntil: '2026-05-05T21:00:00.000Z',
      automationId: previousFinal.automationId,
      slug: previousFinal.slug,
      title: 'Final results · NZ Run',
      schedule: { kind: 'at', at: '2026-04-28T21:00:00.000Z' },
      instructions: 'New persist-then-deliver prompt.',
    }

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      // After the new desired fire by far more than the stale-seed window
      // (1h), but before the obsolete stored fire at 15:00 UTC the next day.
      now: new Date('2026-04-29T08:00:00.000Z'),
      seeds: [newSeed],
      vaultRoot,
    })).resolves.toMatchObject({ updated: 1 })

    expect(managedAutomationMocks.records.get(previousFinal.automationId))
      .toMatchObject({
        activeUntil: '2026-05-05T21:00:00.000Z',
        instructions: 'New persist-then-deliver prompt.',
        // Legacy stored schedule retained so the moment still fires.
        schedule: { kind: 'at', at: '2026-04-29T15:00:00.000Z' },
        status: 'active',
      })
  })

  it('does not preserve a recurring legacy schedule when the new one-shot is stale (would otherwise fire the final review repeatedly)', async () => {
    // Regression guard: only an `at` legacy schedule earns the migration
    // preserve. A `cron`/`every`/`dailyLocal` legacy schedule would fire
    // one-shot instructions on every recurrence, so reconcile must archive.
    const recurringLegacy: StoredAutomationRecord = {
      automationId: 'automation_01JZZZZZZZZZZZZZZZZZZZZZZZ',
      continuityPolicy: 'fresh',
      instructions: 'Old final-results prompt.',
      route: defaultRoute,
      schedule: { kind: 'cron', expression: '0 15 * * *' },
      slug: 'experiment-final-results-nz-run',
      status: 'active',
      summary: 'Old summary',
      tags: ['assistant', 'scheduled', 'murph-managed', 'experiment', 'final-results'],
      title: 'Old final results',
    }
    managedAutomationMocks.records.set(recurringLegacy.automationId, recurringLegacy)

    const newSeed: MurphManagedAutomationSeed = {
      automationId: recurringLegacy.automationId,
      slug: recurringLegacy.slug,
      title: 'Final results · NZ Run',
      schedule: { kind: 'at', at: '2026-04-28T21:00:00.000Z' },
      instructions: 'New persist-then-deliver prompt.',
    }

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      // After the new desired one-shot's expiry window — a recurring legacy
      // schedule would otherwise be retained and fire repeatedly.
      now: new Date('2026-04-29T08:00:00.000Z'),
      seeds: [newSeed],
      vaultRoot,
    })).resolves.toMatchObject({ updated: 1 })

    expect(managedAutomationMocks.records.get(recurringLegacy.automationId))
      .toMatchObject({
        instructions: 'New persist-then-deliver prompt.',
        status: 'archived',
      })
  })

  it('archives an existing one-shot only when both the new and the legacy occurrence have expired', async () => {
    const previousFinal: StoredAutomationRecord = {
      automationId: 'automation_01JZZZZZZZZZZZZZZZZZZZZZZZ',
      continuityPolicy: 'fresh',
      instructions: 'Old final-results prompt.',
      route: defaultRoute,
      schedule: { kind: 'at', at: '2026-04-29T15:00:00.000Z' },
      slug: 'experiment-final-results-nz-run',
      status: 'active',
      summary: 'Old summary',
      tags: ['assistant', 'scheduled', 'murph-managed', 'experiment', 'final-results'],
      title: 'Old final results',
    }
    managedAutomationMocks.records.set(previousFinal.automationId, previousFinal)

    const newSeed: MurphManagedAutomationSeed = {
      automationId: previousFinal.automationId,
      slug: previousFinal.slug,
      title: 'Final results · NZ Run',
      schedule: { kind: 'at', at: '2026-04-28T21:00:00.000Z' },
      instructions: 'New persist-then-deliver prompt.',
    }

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      // After both the new desired fire and the legacy stored fire by far
      // more than the one-shot expiry window.
      now: new Date('2026-04-30T18:00:00.000Z'),
      seeds: [newSeed],
      vaultRoot,
    })).resolves.toMatchObject({ updated: 1 })

    expect(managedAutomationMocks.records.get(previousFinal.automationId))
      .toMatchObject({
        instructions: 'New persist-then-deliver prompt.',
        status: 'archived',
      })
  })

  it('creates a timely one-shot seed but skips it once stale', async () => {
    const featureDropSeed: MurphManagedAutomationSeed = {
      automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3G0',
      slug: 'feature-drop-test',
      title: 'Feature drop test',
      schedule: {
        kind: 'at',
        at: '2026-06-09T14:00:00.000Z',
      },
      instructions: 'Produce one product update.',
    }

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T14:10:00.000Z'),
      seeds: [featureDropSeed],
      vaultRoot,
    })).resolves.toEqual({
      created: 1,
      skipped: 0,
      updated: 0,
    })

    managedAutomationMocks.records.clear()
    managedAutomationMocks.upsertAutomation.mockClear()

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T15:01:00.000Z'),
      seeds: [featureDropSeed],
      vaultRoot,
    })).resolves.toEqual({
      created: 0,
      skipped: 1,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
  })

  it('keeps a required one-shot installable until its finite active boundary', async () => {
    const requiredFinalSeed: MurphManagedAutomationSeed = {
      activeUntil: '2026-06-16T12:00:00.000Z',
      automationId: 'automation_required_final_window',
      continuityPolicy: 'fresh',
      instructions: 'Deliver the required final experiment review.',
      schedule: { kind: 'at', at: '2026-06-09T12:00:00.000Z' },
      slug: 'experiment-final-results-required-window',
      tags: ['experiment', 'final-results', ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG],
      title: 'Final results · Required window',
    }

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      // Six days after the fire is beyond the generic one-hour window but
      // still inside this required review's explicit seven-day boundary.
      now: new Date('2026-06-15T12:00:00.000Z'),
      seeds: [requiredFinalSeed],
      vaultRoot,
    })).resolves.toEqual({
      created: 1,
      skipped: 0,
      updated: 0,
    })
    expect(managedAutomationMocks.records.get(requiredFinalSeed.automationId))
      .toMatchObject({ activeUntil: requiredFinalSeed.activeUntil })

    const extendedSeed = {
      ...requiredFinalSeed,
      activeUntil: '2026-06-17T12:00:00.000Z',
    }
    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-15T12:05:00.000Z'),
      seeds: [extendedSeed],
      vaultRoot,
    })).resolves.toEqual({
      created: 0,
      skipped: 0,
      updated: 1,
    })
    expect(managedAutomationMocks.records.get(requiredFinalSeed.automationId))
      .toMatchObject({ activeUntil: extendedSeed.activeUntil })

    managedAutomationMocks.records.clear()
    managedAutomationMocks.upsertAutomation.mockClear()
    await expect(applyMurphManagedAutomations({
      defaultRoute,
      // The boundary is exclusive: no new stale support is installed at it.
      now: new Date(extendedSeed.activeUntil),
      seeds: [extendedSeed],
      vaultRoot,
    })).resolves.toEqual({
      created: 0,
      skipped: 1,
      updated: 0,
    })
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
  })

})

describe('managed Journal calendar read window', () => {
  it.each([
    { occurrenceAt: '2026-08-31T08:00:00+02:00', start: '2026-08-31T06:00:00.000Z', end: '2026-09-14T06:00:00.000Z' },
    { occurrenceAt: '2026-08-31T16:00:00+02:00', start: '2026-08-31T14:00:00.000Z', end: '2026-09-14T14:00:00.000Z' },
    { occurrenceAt: '2026-10-24T16:00:00+02:00', start: '2026-10-24T14:00:00.000Z', end: '2026-11-07T14:00:00.000Z' },
  ])('uses elapsed UTC hours across offsets and clock changes: $occurrenceAt', ({ occurrenceAt, start, end }) => {
    for (const id of [MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID, MURPH_JOURNAL_CONNECTED_CONTEXT_AFTERNOON_AUTOMATION_ID]) {
      const instructions = buildMurphManagedJournalCalendarWindowInstructions(id, occurrenceAt)
      expect(instructions).toContain(`timeMin: ${start}`)
      expect(instructions).toContain(`timeMax: ${end}`)
    }
  })
  it('does not invent a range for another job or missing/invalid occurrence', () => {
    expect(buildMurphManagedJournalCalendarWindowInstructions('synthetic-reminder', '2026-08-31T06:00:00Z')).toBeNull()
    for (const occurrence of [null, 'invalid']) {
      expect(buildMurphManagedJournalCalendarWindowInstructions(MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID, occurrence)).toBeNull()
    }
  })
})


describe('morning Journal schedule spread', () => {
  const seed = resolveMurphManagedAutomationSeed(MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID)!
  const options = {
    defaultRoute,
    now: new Date('2026-11-17T07:00:00.000Z'),
    runtimeEnv: { [HOSTED_RUNTIME_PROCESS_ENV]: '1' },
    seeds: [seed],
    vaultRoot,
  }

  it('uses a stable vault slot across dates and moved paths and reaches all 30 minute slots', async () => {
    await applyMurphManagedAutomations(options)
    expect(managedAutomationMocks.records.get(seed.automationId)?.schedule)
      .toEqual({ kind: 'dailyLocal', localTime: '08:10' })
    managedAutomationMocks.records.clear()
    await applyMurphManagedAutomations({ ...options, vaultRoot: `${vaultRoot}-moved`, now: new Date('2026-11-18T07:00:00Z') })
    expect(managedAutomationMocks.records.get(seed.automationId)?.schedule)
      .toEqual({ kind: 'dailyLocal', localTime: '08:10' })

    const slots = new Set<string>()
    for (let index = 0; index < 600; index += 1) {
      managedAutomationMocks.records.clear()
      managedAutomationMocks.loadVault.mockResolvedValue({ metadata: { vaultId: `vault_journal_synthetic_${index}` } })
      await applyMurphManagedAutomations(options)
      const schedule = managedAutomationMocks.records.get(seed.automationId)?.schedule
      expect(schedule?.kind).toBe('dailyLocal')
      if (schedule?.kind !== 'dailyLocal') throw new Error('Expected daily Journal schedule')
      expect(schedule.localTime).toMatch(/^08:[0-2][0-9]$/u)
      slots.add(schedule.localTime)
    }
    expect(slots.size).toBe(30)
  })

  it('migrates an existing 08:00 record once without flapping', async () => {
    await applyMurphManagedAutomations(options)
    const record = managedAutomationMocks.records.get(seed.automationId)!
    managedAutomationMocks.records.set(seed.automationId, { ...record, schedule: { kind: 'dailyLocal', localTime: '08:00' } })
    managedAutomationMocks.upsertAutomation.mockClear()
    await expect(applyMurphManagedAutomations(options)).resolves.toMatchObject({ updated: 1 })
    expect(managedAutomationMocks.records.get(seed.automationId)?.schedule).toEqual(record.schedule)
    await expect(applyMurphManagedAutomations(options)).resolves.toMatchObject({ updated: 0, skipped: 1 })
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledTimes(1)
  })

  it.each(['paused', 'archived'] as const)('leaves %s records untouched even without a stable key', async (status) => {
    await applyMurphManagedAutomations(options)
    const record = { ...managedAutomationMocks.records.get(seed.automationId)!, status, schedule: { kind: 'dailyLocal' as const, localTime: '08:00' } }
    managedAutomationMocks.records.set(seed.automationId, record)
    managedAutomationMocks.loadVault.mockClear().mockRejectedValue(new Error('metadata unavailable'))
    managedAutomationMocks.upsertAutomation.mockClear()
    await expect(applyMurphManagedAutomations(options)).resolves.toEqual({ created: 0, updated: 0, skipped: 1 })
    expect(managedAutomationMocks.records.get(seed.automationId)).toEqual(record)
    expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
    expect(managedAutomationMocks.loadVault).not.toHaveBeenCalled()
  })

  it.each([false, true])('skips and requests retry without a vault id (existing: %s)', async (existing) => {
    if (existing) {
      await applyMurphManagedAutomations(options)
      const record = managedAutomationMocks.records.get(seed.automationId)!
      managedAutomationMocks.records.set(seed.automationId, { ...record, schedule: { kind: 'dailyLocal', localTime: '08:00' } })
    }
    const before = managedAutomationMocks.records.get(seed.automationId)
    for (const metadata of [{}, { vaultId: '   ' }]) {
      managedAutomationMocks.loadVault.mockResolvedValue({ metadata })
      managedAutomationMocks.upsertAutomation.mockClear()
      await expect(applyMurphManagedAutomations(options)).resolves.toEqual({ created: 0, updated: 0, skipped: 1, stableKeyRetryNeeded: true })
      expect(managedAutomationMocks.records.get(seed.automationId)).toEqual(before)
      expect(managedAutomationMocks.upsertAutomation).not.toHaveBeenCalled()
    }
    const error = new Error('metadata unavailable')
    managedAutomationMocks.loadVault.mockRejectedValue(error)
    await expect(applyMurphManagedAutomations(options)).resolves.toMatchObject({ skipped: 1, stableKeyRetryNeeded: true, stableKeyFailure: error })
  })
})

describe('managed maintenance minute spreading', () => {
  it.each([
    {
      automationId: MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
      baseExpression: '0 3 * * 1,3,5',
      label: 'overnight memory consolidation',
      pattern: /^([0-5]?[0-9]) 3 \* \* 1,3,5$/u,
      route: defaultRoute,
    },
    {
      automationId: MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
      baseExpression: '0 4 * * 2,5',
      label: 'group room model consolidation',
      pattern: /^([0-5]?[0-9]) 4 \* \* 2,5$/u,
      route: groupChatRoute,
    },
  ])('spreads $label across all 60 minutes deterministically and migrates existing :00 records once', async ({
    automationId,
    baseExpression,
    pattern,
    route,
  }) => {
    const seed = MURPH_MANAGED_AUTOMATIONS.find((entry) => entry.automationId === automationId)!
    const options = {
      defaultRoute: route,
      now: new Date('2026-12-04T12:00:00.000Z'),
      runtimeEnv: { [HOSTED_RUNTIME_PROCESS_ENV]: '1' },
      seeds: [seed],
      vaultRoot,
    }

    await applyMurphManagedAutomations(options)
    const first = managedAutomationMocks.records.get(automationId)?.schedule
    expect(first?.kind).toBe('cron')
    if (first?.kind !== 'cron') throw new Error('Expected cron maintenance schedule')
    expect(first.expression).toMatch(pattern)

    // Migrate an existing legacy :00 record once without flapping.
    managedAutomationMocks.records.set(automationId, {
      ...managedAutomationMocks.records.get(automationId)!,
      schedule: { kind: 'cron', expression: baseExpression },
    })
    managedAutomationMocks.upsertAutomation.mockClear()
    await expect(applyMurphManagedAutomations(options)).resolves.toMatchObject({ updated: 1 })
    expect(managedAutomationMocks.records.get(automationId)?.schedule).toEqual(first)
    await expect(applyMurphManagedAutomations(options)).resolves.toMatchObject({ updated: 0, skipped: 1 })
    expect(managedAutomationMocks.upsertAutomation).toHaveBeenCalledTimes(1)

    const minutes = new Set<string>()
    for (let index = 0; index < 800; index += 1) {
      managedAutomationMocks.records.clear()
      managedAutomationMocks.loadVault.mockResolvedValue({
        metadata: { vaultId: `vault_maintenance_spread_${index}` },
      })
      await applyMurphManagedAutomations(options)
      const schedule = managedAutomationMocks.records.get(automationId)?.schedule
      expect(schedule?.kind).toBe('cron')
      if (schedule?.kind !== 'cron') throw new Error('Expected cron maintenance schedule')
      const match = pattern.exec(schedule.expression)
      expect(match).not.toBeNull()
      minutes.add(match![1]!)
    }
    expect(minutes.size).toBe(60)
  })
})

describe('route-unavailable managed automation recovery', () => {
  const hostPauseTag = 'system:managed-automation:route-unavailable-pause'
  const staleLinqRoute = {
    channel: 'linq',
    deliverySource: null,
    deliveryTarget: 'stale-linq-chat',
    identityId: null,
    participantId: null,
    threadId: null,
    threadIsDirect: true,
  } as const
  const liveTelegramRoute = {
    channel: 'telegram',
    deliverySource: null,
    deliveryTarget: 'tg-live-77',
    identityId: null,
    participantId: null,
    threadId: 'tg-live-77',
    threadIsDirect: true,
  } as const

  it('reactivates and rebinds route-unavailable paused member automations on a live direct foreground route without unpausing user-paused ones', async () => {
    const hostedEnv = { [HOSTED_RUNTIME_PROCESS_ENV]: '1' }
    await applyMurphManagedAutomations({
      defaultRoute: staleLinqRoute,
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })
    await ensureAutomaticMealCloseoutAutomation({
      defaultRoute: staleLinqRoute,
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })

    const digest = managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID)!
    const journal = managedAutomationMocks.records.get(MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID)!
    const mealCloseout = managedAutomationMocks.records.get(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID)!
    const insight = managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID)!

    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID, {
      ...digest,
      status: 'paused',
      tags: [...digest.tags, hostPauseTag],
    })
    managedAutomationMocks.records.set(MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID, {
      ...journal,
      status: 'paused',
      tags: [...journal.tags, hostPauseTag],
    })
    managedAutomationMocks.records.set(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID, {
      ...mealCloseout,
      status: 'paused',
      tags: [...mealCloseout.tags, hostPauseTag],
    })
    // User-paused without the host marker tag must stay paused.
    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID, {
      ...insight,
      status: 'paused',
    })

    // Background pass without an explicit live defaultRoute must not reactivate from stale vault routes.
    await applyMurphManagedAutomations({
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })
    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID)?.status).toBe('paused')
    expect(managedAutomationMocks.records.get(MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID)?.status).toBe('paused')
    expect(managedAutomationMocks.records.get(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID)?.status).toBe('paused')

    // Unknown audience (threadIsDirect omitted) must not reactivate or clear the marker.
    await applyMurphManagedAutomations({
      defaultRoute: {
        channel: 'telegram',
        deliverySource: null,
        deliveryTarget: 'tg-unknown-audience',
        identityId: null,
        participantId: null,
        threadId: 'tg-unknown-audience',
      },
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })
    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID)?.status).toBe('paused')
    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID)?.tags).toContain(hostPauseTag)

    // Foreground turn with a known direct route reactivates and rebinds all route-unavailable records via versioned patch.
    await applyMurphManagedAutomations({
      defaultRoute: liveTelegramRoute,
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })

    for (const automationId of [
      MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID,
      MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
    ]) {
      const updated = managedAutomationMocks.records.get(automationId)
      expect(updated?.status).toBe('active')
      expect(updated?.route).toEqual(liveTelegramRoute)
      expect(updated?.tags).not.toContain(hostPauseTag)
    }
    expect(managedAutomationMocks.records.get(MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID)?.schedule).toEqual(
      journal.schedule,
    )
    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID)?.status).toBe('paused')
    expect(managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID)?.route).toEqual(staleLinqRoute)
    expect(managedAutomationMocks.clearAssistantCronCanonicalContinuityBindings).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID }),
    )
    expect(managedAutomationMocks.clearAssistantCronCanonicalContinuityBindings).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID }),
    )
  })

  it('recovers a host-paused weekly digest with a queued device-activity one-shot without overwriting its payload', async () => {
    const hostedEnv = { [HOSTED_RUNTIME_PROCESS_ENV]: '1' }
    await applyMurphManagedAutomations({
      defaultRoute: staleLinqRoute,
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })
    const digest = managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID)!
    const queuedSchedule = { at: '2026-12-02T14:30:00.000Z', kind: 'at' as const }
    const queuedInstructions = 'Deliver the queued post-sleep weekly digest occurrence.'
    managedAutomationMocks.records.set(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID, {
      ...digest,
      instructions: queuedInstructions,
      schedule: queuedSchedule,
      status: 'paused',
      tags: [...digest.tags, 'custom-queued-tag', hostPauseTag],
      updatedAt: '2026-12-01T12:00:00.000Z',
    })

    await applyMurphManagedAutomations({
      defaultRoute: liveTelegramRoute,
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })

    const recovered = managedAutomationMocks.records.get(MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID)!
    expect(recovered.status).toBe('active')
    expect(recovered.route).toEqual(liveTelegramRoute)
    expect(recovered.schedule).toEqual(queuedSchedule)
    expect(recovered.instructions).toBe(queuedInstructions)
    expect(recovered.tags).toContain('custom-queued-tag')
    expect(recovered.tags).not.toContain(hostPauseTag)
    expect(managedAutomationMocks.clearAssistantCronCanonicalContinuityBindings).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID }),
    )
  })

  it('recovers meal closeout from capture-envelope threadId-only and verified email routes and respects concurrent version conflicts', async () => {
    const hostedEnv = { [HOSTED_RUNTIME_PROCESS_ENV]: '1' }
    await ensureAutomaticMealCloseoutAutomation({
      defaultRoute: staleLinqRoute,
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })
    const initial = managedAutomationMocks.records.get(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID)!

    // Capture envelope passes threadId with deliveryTarget: null for Linq/Telegram.
    managedAutomationMocks.inferAssistantBindingDelivery.mockImplementation((input?: {
      channel?: string | null
      conversation?: { threadId?: string | null } | null
    }) => (
      (input?.channel === 'telegram' || input?.channel === 'linq') && input.conversation?.threadId
        ? { kind: 'thread', target: input.conversation.threadId }
        : null
    ))
    managedAutomationMocks.records.set(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID, {
      ...initial,
      status: 'paused',
      tags: [...initial.tags, hostPauseTag],
    })
    await ensureAutomaticMealCloseoutAutomation({
      defaultRoute: {
        channel: 'telegram',
        deliverySource: null,
        deliveryTarget: null,
        identityId: null,
        participantId: null,
        threadId: 'tg-capture-thread-9',
        threadIsDirect: true,
      },
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })
    expect(managedAutomationMocks.records.get(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID)).toMatchObject({
      route: {
        channel: 'telegram',
        deliveryTarget: null,
        threadId: 'tg-capture-thread-9',
        threadIsDirect: true,
      },
      status: 'active',
    })

    // Capture envelope verified email fallback also reactivates meal closeout.
    const afterThread = managedAutomationMocks.records.get(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID)!
    managedAutomationMocks.records.set(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID, {
      ...afterThread,
      status: 'paused',
      tags: [...afterThread.tags, hostPauseTag],
    })
    await ensureAutomaticMealCloseoutAutomation({
      defaultRoute: {
        channel: 'email',
        deliverySource: null,
        deliveryTarget: 'member@example.test',
        identityId: null,
        participantId: null,
        threadId: null,
        threadIsDirect: true,
      },
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })
    expect(managedAutomationMocks.records.get(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID)).toMatchObject({
      route: {
        channel: 'email',
        deliveryTarget: 'member@example.test',
        threadId: null,
        threadIsDirect: true,
      },
      status: 'active',
    })

    // Concurrent revision change between showAutomation and patchAutomation must not overwrite.
    const beforeConflict = managedAutomationMocks.records.get(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID)!
    managedAutomationMocks.records.set(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID, {
      ...beforeConflict,
      status: 'paused',
      tags: [...beforeConflict.tags, hostPauseTag],
      updatedAt: '2026-12-01T10:00:00.000Z',
    })
    const originalPatch = managedAutomationMocks.patchAutomation.getMockImplementation()!
    managedAutomationMocks.patchAutomation.mockImplementationOnce(async (patchInput) => {
      const current = managedAutomationMocks.records.get(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID)!
      managedAutomationMocks.records.set(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID, {
        ...current,
        status: 'archived',
        updatedAt: '2026-12-01T10:05:00.000Z',
      })
      return await originalPatch(patchInput)
    })
    await applyMurphManagedAutomations({
      defaultRoute: liveTelegramRoute,
      routeValidationProfile: 'hosted',
      runtimeEnv: hostedEnv,
      vaultRoot,
    })
    expect(managedAutomationMocks.records.get(MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID)?.status).toBe('archived')
  })
})
