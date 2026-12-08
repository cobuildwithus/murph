import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  initializeVault,
  loadVault,
  patchAutomation,
  pauseAutomationForUnavailableRoute,
  showAutomation,
  upsertAutomation,
} from '@murphai/core'
import { buildAutomationSupportSeriesTag } from '@murphai/contracts'
import {
  HOSTED_RUNTIME_PROCESS_ENV,
} from '@murphai/hosted-execution/env'
import { serializeHostedEmailThreadTarget } from '@murphai/runtime-state'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
  MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
  MURPH_MANAGED_AUTOMATIONS,
  MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID,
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
  type MurphManagedAutomationDiagnosticStage,
  type MurphOnboardingFollowupDiagnostic,
} from '../src/assistant/managed-automations.ts'
import {
  completeAssistantOnboarding,
  readAssistantOnboardingState,
  resolveAssistantOnboardingStatePath,
  startAssistantOnboarding,
} from '../src/assistant/onboarding-state.ts'
import { ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG } from '../src/assistant/automation-tags.ts'
import { upsertAssistantCronAutomation } from '../src/assistant/cron/authoring.ts'
import { listAssistantCronJobs } from '../src/assistant/cron.ts'
import { resolveAssistantCronDefaultTimeZone } from '../src/assistant/cron/canonical-jobs.ts'
import { computeAssistantCronFirstRunAfterCurrentLocalDay } from '../src/assistant/cron/schedule.ts'
import * as assistantCronRuntimeState from '../src/assistant/cron/runtime-state.ts'
import {
  resolveMurphOnboardingFollowupActiveUntil,
  resolveMurphOnboardingFollowupSchedule,
} from '../src/assistant/onboarding-followup-automation.ts'
import { resolveAssistantStatePaths } from '../src/assistant/store/paths.ts'
import { createTempVaultContext } from './test-helpers.ts'
import {
  onboardingFollowupPredecessorDefinitions,
} from './onboarding-followup-predecessor-fixtures.ts'

const tempRoots: string[] = []

const defaultRoute = {
  channel: 'telegram',
  deliveryTarget: 'telegram-thread-1',
  identityId: null,
  participantId: null,
  threadId: null,
}

const historicalRecurringOnboardingFollowupDefinition = {
  continuityPolicy: 'preserve' as const,
  instructions: [
    'Goal: advance Murph onboarding through an anchored health aspiration, a finite health-context foundation, and a contextual return without turning it into a drip questionnaire or unsolicited plan. Ordinary health help remains available while onboarding is open. The first scheduled occurrence is intentionally deferred until the next local day after the relationship begins.',
    '',
    'Before deciding, read and follow `$MURPH_ASSISTANT_SKILLS_ROOT/murph-onboarding/SKILL.md`, run `vault-cli assistant onboarding resume-context --format json`, and read the available recent user messages. The skill is the single owner of conversation order, checkpoint meaning, persistence, and completion; do not create a second state machine in this automation.',
    '',
    'Success criteria: onboarding is no longer open, or exactly one skill-approved, reply-oriented onboarding question usefully advances the relationship.',
    '',
    'If `onboarding.status` is `completed`, return skip. The managed-automation owner archives this follow-up deterministically.',
    '',
    'If the onboarding skill says the visible and saved evidence satisfies answered completion, or shows an overall decline, run its required completion command. Whether completion succeeds or fails, return skip without messaging; the managed-automation owner retires the follow-up after completion.',
    '',
    'Otherwise use exactly the next unresolved step from the onboarding skill, including aspiration capture, explicit parking, foundation questions, contextual return, and its targeted-read rules for omitted, truncated, or errored evidence. If that step is only a reflection or parking transition, combine it with the next skill-approved question when the skill permits; otherwise return skip. Do not compress, reorder, or bypass that policy merely because this is a scheduled run.',
    '',
    'This automation never owns a promised check-in, reminder, or proactive support action. Those use the canonical plan and dedicated automation required by `behavior-followthrough`, which owns timing, due evaluation, delivery, retry, and skip behavior.',
    '',
    'Before sending, triple-check the snapshot and recent messages for an answer, skip, defer, or decline. Do not re-ask known or resolved context. If the latest onboarding question is unanswered, do not rotate to another setup question or repeat it through this daily automation; return skip. Honor requested timing, and return skip whenever there is no timely, useful onboarding continuation.',
    '',
    "Output: send one brief, natural, low-pressure in-chat continuation only when it advances unfinished onboarding. Every user-facing scheduled continuation must include exactly one easy, reply-oriented question; otherwise return skip. Do not mention internal state, setup completion, or this automation, and do not use a fixed script. The user's reply will be handled by the next normal Murph onboarding turn.",
  ].join('\n'),
  slug: 'finish-onboarding-followup',
  summary:
    'Daily aspiration-and-foundation continuation check until Murph onboarding is complete.',
  tags: [
    'assistant',
    'scheduled',
    'murph-managed',
    'onboarding',
    'murph-managed:onboarding-followup',
  ],
  title: 'Finish Murph onboarding follow-up',
} as const

const immediatePreviousOneshotOnboardingFollowupDefinition = {
  continuityPolicy: 'preserve' as const,
  instructions: [
    'Goal: make one finite, low-pressure final attempt to reopen unfinished Murph onboarding and get a reply. This one-shot is consumed whether you send or skip. Never create, re-enable, or reschedule another onboarding follow-up; ordinary health help and reply-driven onboarding remain available after this run.',
    '',
    'Before deciding, read and follow `$MURPH_ASSISTANT_SKILLS_ROOT/murph-onboarding/SKILL.md`, run `vault-cli assistant onboarding resume-context --format json`, and read the available recent user messages. The skill is the single owner of conversation order, checkpoint meaning, persistence, and completion; do not create a second state machine in this automation.',
    '',
    'Success criteria: onboarding is no longer open, or one brief, skill-compatible question gives the member an easy way to reply and continue.',
    '',
    'If `onboarding.status` is `completed`, return skip. The managed-automation owner archives this follow-up deterministically.',
    '',
    'This background occurrence must never run the onboarding completion command or otherwise mutate onboarding state. If the visible and saved evidence shows onboarding is already answered, declined, deferred, or no longer useful to reopen, return an ordinary skip. Only a later foreground user reply may advance or complete onboarding.',
    '',
    'Otherwise use exactly the next unresolved step from the onboarding skill, including aspiration capture, explicit parking, foundation questions, contextual return, and its targeted-read rules for omitted, truncated, or errored evidence. If that step is only a reflection or parking transition, combine it with the next skill-approved question when the skill permits; otherwise return skip. Do not compress, reorder, or bypass that policy merely because this is a scheduled run.',
    '',
    'This automation never owns a promised check-in, reminder, or proactive support action. Those use the canonical plan and dedicated automation required by `behavior-followthrough`, which owns timing, due evaluation, delivery, retry, and skip behavior.',
    '',
    'Before sending, triple-check the snapshot and recent messages for an answer, skip, defer, decline, or a newer topic that should win. Follow the onboarding skill’s finite next-day recovery rule exactly. Do not re-ask known or resolved context, repeat an unanswered setup question, or rotate to another setup question. Honor requested timing and return skip after an explicit decline, a request not to follow up, or whenever the finite reopening question would not be timely or useful.',
    '',
    "Output: send at most one brief, natural, low-pressure in-chat continuation. It must contain exactly one easy, reply-oriented question; otherwise return an ordinary skip. Do not mention internal state, setup completion, final attempts, schedules, or this automation, and do not use a fixed script. The user's reply will be handled by the next normal Murph onboarding turn.",
  ].join('\n'),
  slug: 'finish-onboarding-followup',
  summary:
    'One finite next-day invitation to continue unfinished Murph onboarding.',
  tags: [
    'assistant',
    'scheduled',
    'murph-managed',
    'onboarding',
    'murph-managed:onboarding-followup',
  ],
  title: 'Final Murph onboarding follow-up',
} as const

function expectCronSchedule(
  schedule: NonNullable<Awaited<ReturnType<typeof showAutomation>>>['schedule'] | undefined,
): void {
  expect(schedule?.kind).toBe('cron')
}

const legacyOnboardingFollowupInstructions = [
  'This scheduled check helps continue Murph setup.',
  '',
  'First inspect onboarding status with `vault-cli assistant onboarding status`.',
  '',
  'If onboarding is completed or declined, run `vault-cli automation set-status finish-onboarding-followup --status archived` and return skip.',
  '',
  'If onboarding is still open, offer one brief, natural in-chat message inviting setup to continue. Keep it low-pressure, do not mention internal state, and do not use a fixed script.',
].join('\n')

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0, tempRoots.length).map((root) =>
      rm(root, { force: true, recursive: true })
    ),
  )
})

async function createVaultRoot(): Promise<string> {
  const context = await createTempVaultContext('murph-managed-automations-core-')
  tempRoots.push(context.parentRoot)
  await initializeVault({ vaultRoot: context.vaultRoot })
  return context.vaultRoot
}

async function startOnboarding(input: {
  startedAt: string
  vaultRoot: string
}): Promise<void> {
  await startAssistantOnboarding({
    startedAt: input.startedAt,
    vault: input.vaultRoot,
  })
}

describe('applyMurphManagedAutomations core integration', () => {
  it.each(['active', 'paused'] as const)(
    'archives a persisted %s Personal Patterns job without reseeding it', async (status) => {
      const vaultRoot = await createVaultRoot()
      const now = new Date('2026-10-19T17:10:00.000Z')
      const legacySchedule = { kind: 'cron' as const, expression: '0 13 * * *', timeZone: 'America/New_York' }
      await upsertAutomation({
        automationId: MURPH_RETIRED_PERSONAL_PATTERNS_UPDATE_AUTOMATION_ID,
        continuityPolicy: 'fresh',
        instructions: 'Retired synthetic daily pattern check.',
        now: new Date('2026-09-01T00:00:00.000Z'),
        route: defaultRoute,
        schedule: legacySchedule,
        slug: 'personal-patterns-update',
        status,
        tags: ['assistant', 'scheduled', 'murph-managed', 'murph-managed:personal-patterns-update'],
        title: 'Retired pattern check',
        vaultRoot,
      })

      await expect(applyMurphManagedAutomations({ defaultRoute, now, vaultRoot })).resolves.toEqual({
        created: 3,
        skipped: 0,
        updated: 1,
      })
      // Retirement archives in place; it never migrates the retired schedule.
      await expect(showAutomation({
        automationId: MURPH_RETIRED_PERSONAL_PATTERNS_UPDATE_AUTOMATION_ID,
        vaultRoot,
      })).resolves.toMatchObject({
        schedule: legacySchedule,
        slug: 'personal-patterns-update',
        status: 'archived',
      })

      await expect(applyMurphManagedAutomations({ defaultRoute, now, vaultRoot })).resolves.toEqual({
        created: 0,
        skipped: 3,
        updated: 0,
      })
      await expect(showAutomation({
        automationId: MURPH_RETIRED_PERSONAL_PATTERNS_UPDATE_AUTOMATION_ID,
        vaultRoot,
      })).resolves.toMatchObject({ status: 'archived' })
    },
  )

  it('preserves a member automation using the retired Patterns slug', async () => {
    const vaultRoot = await createVaultRoot()
    const memberJob = await upsertAutomation({
      automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3F8',
      continuityPolicy: 'preserve',
      instructions: 'Keep this member-authored reminder.',
      now: new Date('2026-09-01T00:00:00.000Z'),
      route: defaultRoute,
      schedule: { kind: 'cron', expression: '0 9 * * 1' },
      slug: 'personal-patterns-update',
      status: 'active',
      tags: ['user'],
      title: 'My reminder',
      vaultRoot,
    })
    await applyMurphManagedAutomations({ defaultRoute, now: new Date('2026-10-19T17:10:00.000Z'), vaultRoot })
    await expect(showAutomation({ automationId: memberJob.record.automationId, vaultRoot }))
      .resolves.toEqual(memberJob.record)
  })

  it('does not seed Personal Patterns into a fresh vault', async () => {
    const vaultRoot = await createVaultRoot()
    expect(MURPH_MANAGED_AUTOMATIONS.map((seed) => seed.automationId))
      .not.toContain(MURPH_RETIRED_PERSONAL_PATTERNS_UPDATE_AUTOMATION_ID)

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-10-19T17:10:00.000Z'),
      vaultRoot,
    })

    await expect(showAutomation({
      automationId: MURPH_RETIRED_PERSONAL_PATTERNS_UPDATE_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
    await expect(showAutomation({
      slug: 'personal-patterns-update',
      vaultRoot,
    })).resolves.toBeNull()
  })

  it.each(['active', 'paused'] as const)(
    'archives a persisted %s research scout job without reseeding it', async (status) => {
      const vaultRoot = await createVaultRoot()
      const now = new Date('2026-10-19T17:10:00.000Z')
      const legacySchedule = { kind: 'cron' as const, expression: '0 13 * * *', timeZone: 'America/New_York' }
      await upsertAutomation({
        automationId: MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID,
        continuityPolicy: 'fresh',
        instructions: 'Retired synthetic weekly research check.',
        now: new Date('2026-09-01T00:00:00.000Z'),
        route: defaultRoute,
        schedule: legacySchedule,
        slug: 'weekly-health-research-scout',
        status,
        tags: ['assistant', 'scheduled', 'murph-managed', 'murph-managed:weekly-health-research-scout'],
        title: 'Retired research check',
        vaultRoot,
      })

      await expect(applyMurphManagedAutomations({ defaultRoute, now, vaultRoot })).resolves.toEqual({
        created: 3,
        skipped: 0,
        updated: 1,
      })
      // Retirement archives in place; it never migrates the retired schedule.
      await expect(showAutomation({
        automationId: MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID,
        vaultRoot,
      })).resolves.toMatchObject({
        schedule: legacySchedule,
        slug: 'weekly-health-research-scout',
        status: 'archived',
      })

      await expect(applyMurphManagedAutomations({ defaultRoute, now, vaultRoot })).resolves.toEqual({
        created: 0,
        skipped: 3,
        updated: 0,
      })
      await expect(showAutomation({
        automationId: MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID,
        vaultRoot,
      })).resolves.toMatchObject({ status: 'archived' })
    },
  )

  it('preserves a member automation using the retired scout slug', async () => {
    const vaultRoot = await createVaultRoot()
    const memberJob = await upsertAutomation({
      automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3F8',
      continuityPolicy: 'preserve',
      instructions: 'Keep this member-authored reminder.',
      now: new Date('2026-09-01T00:00:00.000Z'),
      route: defaultRoute,
      schedule: { kind: 'cron', expression: '0 9 * * 1' },
      slug: 'weekly-health-research-scout',
      status: 'active',
      tags: ['user'],
      title: 'My reminder',
      vaultRoot,
    })
    await applyMurphManagedAutomations({ defaultRoute, now: new Date('2026-10-19T17:10:00.000Z'), vaultRoot })
    await expect(showAutomation({ automationId: memberJob.record.automationId, vaultRoot }))
      .resolves.toEqual(memberJob.record)
  })

  it('does not seed research scout into a fresh vault', async () => {
    const vaultRoot = await createVaultRoot()
    expect(MURPH_MANAGED_AUTOMATIONS.map((seed) => seed.automationId))
      .not.toContain(MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID)

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-10-19T17:10:00.000Z'),
      vaultRoot,
    })

    await expect(showAutomation({
      automationId: MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
    await expect(showAutomation({
      slug: 'weekly-health-research-scout',
      vaultRoot,
    })).resolves.toBeNull()
  })

  it('seeds one finite follow-up from durable onboarding start and preserves archive', async () => {
    const vaultRoot = await createVaultRoot()
    const route = {
      channel: 'telegram',
      deliveryTarget: 'telegram-direct-target',
      identityId: 'telegram-bot-identity',
      participantId: 'telegram-direct-participant',
      threadId: 'telegram-direct-thread',
      threadIsDirect: true,
    }
    const ambientRoute = {
      ...route,
      deliveryTarget: 'different-ambient-target',
      participantId: 'different-ambient-participant',
      threadId: 'different-ambient-thread',
    }
    await applyMurphManagedAutomations({
      defaultRoute: ambientRoute,
      now: new Date('2026-08-20T12:00:00.000Z'),
      vaultRoot,
    })
    await expect(showAutomation({
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      vaultRoot,
    })).resolves.toBeNull()

    await startOnboarding({
      startedAt: '2026-08-20T12:01:00.000Z',
      vaultRoot,
    })

    // Replaying activation cannot move the original onboarding window.
    await startOnboarding({
      startedAt: '2026-08-21T12:01:00.000Z',
      vaultRoot,
    })
    await expect(readAssistantOnboardingState(vaultRoot)).resolves.toMatchObject({
      createdAt: '2026-08-20T12:01:00.000Z',
      status: 'open',
    })

    await applyMurphManagedAutomations({
      defaultRoute: null,
      now: new Date('2026-08-22T12:01:30.000Z'),
      vaultRoot,
    })
    await expect(showAutomation({
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      vaultRoot,
    })).resolves.toBeNull()

    // The first available direct route completes the activation-owned seed.
    await applyMurphManagedAutomations({
      defaultRoute: route,
      now: new Date('2026-08-22T12:02:00.000Z'),
      vaultRoot,
    })

    const automation = await showAutomation({
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      vaultRoot,
    })
    expect(automation).toMatchObject({
      instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
      route,
      schedule: { kind: 'dailyLocal' },
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      status: 'active',
    })
    const timeZone = await resolveAssistantCronDefaultTimeZone(vaultRoot)
    const originalFirstOccurrenceAt =
      computeAssistantCronFirstRunAfterCurrentLocalDay({
        after: new Date('2026-08-20T12:01:00.000Z'),
        schedule: {
          ...resolveMurphOnboardingFollowupSchedule(
            (await loadVault({ vaultRoot })).metadata.vaultId,
          ),
          timeZone,
        },
      })
    expect(automation?.activeUntil).toBe(
      resolveMurphOnboardingFollowupActiveUntil({
        scheduledAt: originalFirstOccurrenceAt,
        timeZone,
      }),
    )

    await applyMurphManagedAutomations({
      now: new Date('2026-08-22T12:03:00.000Z'),
      vaultRoot,
    })
    await expect(showAutomation({
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      vaultRoot,
    })).resolves.toMatchObject({ automationId: automation?.automationId })

    await patchAutomation({
      lookup: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      status: 'archived',
      vaultRoot,
    })
    await applyMurphManagedAutomations({
      now: new Date('2026-08-22T12:04:00.000Z'),
      vaultRoot,
    })
    await expect(showAutomation({
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      vaultRoot,
    })).resolves.toMatchObject({ status: 'archived' })
  })

  it('does not turn an expired onboarding start into a new follow-up window', async () => {
    const vaultRoot = await createVaultRoot()
    const route = {
      channel: 'telegram',
      deliveryTarget: 'telegram-historical-target',
      identityId: 'telegram-historical-identity',
      participantId: 'telegram-historical-participant',
      threadId: 'telegram-historical-thread',
      threadIsDirect: true,
    }
    await startOnboarding({
      startedAt: '2026-07-01T12:01:00.000Z',
      vaultRoot,
    })
    await applyMurphManagedAutomations({
      defaultRoute: route,
      now: new Date('2026-08-20T12:02:00.000Z'),
      vaultRoot,
    })

    await expect(showAutomation({
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      vaultRoot,
    })).resolves.toBeNull()
  })

  it.each([
    ['a Telegram group', { channel: 'telegram', threadIsDirect: false }, false],
    ['a Linq direct chat', { channel: 'linq', threadIsDirect: true }, true],
  ])('seeds the onboarding follow-up for %s only when direct', async (
    _label,
    override,
    shouldSeed,
  ) => {
    const vaultRoot = await createVaultRoot()
    const route = {
      channel: override.channel,
      deliveryTarget: 'channel-target',
      identityId: 'channel-identity',
      participantId: null,
      threadId: 'channel-thread',
      threadIsDirect: override.threadIsDirect,
    }
    await startAssistantOnboarding({
      startedAt: '2026-08-20T12:01:00.000Z',
      vault: vaultRoot,
    })
    await applyMurphManagedAutomations({
      defaultRoute: route,
      now: new Date('2026-08-20T12:02:00.000Z'),
      vaultRoot,
    })

    const automation = await showAutomation({
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      vaultRoot,
    })
    expect(automation === null).toBe(!shouldSeed)
  })

  it.each([
    ['completed', 'user_answered'],
    ['declined', 'user_declined'],
  ] as const)(
    'does not reopen a %s onboarding relationship after activation',
    async (_label, completionReason) => {
      const vaultRoot = await createVaultRoot()
      const route = {
        channel: 'telegram',
        deliveryTarget: 'telegram-completed-target',
        identityId: 'telegram-completed-identity',
        participantId: null,
        threadId: 'telegram-completed-thread',
        threadIsDirect: true,
      }
      await startOnboarding({
        startedAt: '2026-08-20T12:01:00.000Z',
        vaultRoot,
      })
      await completeAssistantOnboarding({
        completedAt: '2026-08-20T12:02:00.000Z',
        reason: completionReason,
        vault: vaultRoot,
      })

      await applyMurphManagedAutomations({
        defaultRoute: route,
        now: new Date('2026-08-20T12:03:00.000Z'),
        vaultRoot,
      })

      await expect(showAutomation({
        slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
        vaultRoot,
      })).resolves.toBeNull()
    },
  )

  it('persists one automatic meal closeout through the canonical automation registry', async () => {
    const vaultRoot = await createVaultRoot()

    await expect(showAutomation({
      automationId: MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()

    const first = await ensureAutomaticMealCloseoutAutomation({
      defaultRoute,
      now: new Date('2026-07-22T14:01:00.000Z'),
      vaultRoot,
    })
    const replay = await ensureAutomaticMealCloseoutAutomation({
      defaultRoute,
      now: new Date('2026-07-22T14:02:00.000Z'),
      vaultRoot,
    })

    expect(first).toMatchObject({
      automationId: MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
      route: defaultRoute,
      schedule: {
        kind: 'dailyLocal',
        localTime: '21:00',
      },
      slug: 'automatic-meal-daily-closeout',
      status: 'active',
    })
    expect(replay).toEqual(first)
  })

  it('keeps diagnostic stage reporting best-effort', async () => {
    const vaultRoot = await createVaultRoot()

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      onDiagnosticStage() {
        throw new Error('diagnostic sink unavailable')
      },
      seeds: [],
      vaultRoot,
    })).resolves.toEqual({
      created: 0,
      skipped: 0,
      updated: 0,
    })
  })

  it('still creates unrelated automations when experiment lifecycle staging fails', async () => {
    const vaultRoot = await createVaultRoot()
    // A stray Markdown document is the one entry the experiment scan still
    // refuses, and it must not take the rest of the pass down with it.
    await writeFile(
      join(vaultRoot, 'bank/experiments/Stray Copy.md'),
      '---\nslug: stray\n---\n',
      'utf8',
    )

    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result.created).toBe(3)
    expect(result.experimentLifecycleFailure).toMatchObject({
      code: 'EXPERIMENT_STORAGE_INVALID',
    })
    expect(
      await showAutomation({
        automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
        vaultRoot,
      }),
    ).toMatchObject({ status: 'active' })
  })

  it('never archives live experiment automations when the experiment scan fails', async () => {
    const vaultRoot = await createVaultRoot()
    // An existing, active experiment support-series automation. A failed scan
    // leaves desired experiment state unknown, so this must survive untouched:
    // reconciling an empty desired set here would archive the user's live
    // experiment check-ins and they cannot all be recovered afterwards.
    const supportSeriesTag = buildAutomationSupportSeriesTag(
      'experiment-lifecycle:sleep-reset',
    )
    const experimentAutomationId = 'automation_01K2WKKY3F8Q4R5S6T7V8W9XAC'
    await upsertAutomation({
      automationId: experimentAutomationId,
      continuityPolicy: 'fresh',
      instructions: 'Existing experiment check-in.',
      route: defaultRoute,
      schedule: { kind: 'every', everyMs: 24 * 60 * 60 * 1000 },
      slug: 'experiment-check-in',
      status: 'active',
      tags: [supportSeriesTag],
      title: 'Experiment check-in',
      vaultRoot,
    })

    await writeFile(
      join(vaultRoot, 'bank/experiments/Stray Copy.md'),
      '---\nslug: stray\n---\n',
      'utf8',
    )

    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    expect(result.experimentLifecycleFailure).toMatchObject({
      code: 'EXPERIMENT_STORAGE_INVALID',
    })
    expect(result.created).toBe(3)
    expect(
      await showAutomation({ automationId: experimentAutomationId, vaultRoot }),
    ).toMatchObject({ status: 'active' })
  })

  it('creates managed health automations through the canonical automation registry', async () => {
    const vaultRoot = await createVaultRoot()
    const diagnosticStages: MurphManagedAutomationDiagnosticStage[] = []

    const result = await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      onDiagnosticStage(diagnostic) {
        diagnosticStages.push(diagnostic)
      },
      vaultRoot,
    })
    expect(result).toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })
    expect(diagnosticStages).toEqual([
      { stage: 'experiment_lifecycle' },
      { stage: 'onboarding_goal_checkin' },
      { stage: 'seed_composition' },
      ...Array.from({ length: 3 }, (_value, seedIndex) => ({
        seedCount: 3,
        seedPosition: seedIndex + 1,
        stage: 'managed_seed' as const,
      })),
      { stage: 'onboarding_followup' },
      { stage: 'experiment_support_series' },
    ])

    const record = await showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      vaultRoot,
    })

    expect(record).toMatchObject({
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      route: defaultRoute,
      slug: 'weekly-health-digest',
      status: 'active',
      title: 'Weekly health digest',
    })
    expect(record?.tags).toContain('murph-managed:weekly-health-digest')
    expect(record?.tags).not.toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(record?.instructions).toContain('still remember ten seconds after reading')
    expect(record?.instructions).toContain('murph.device')
    expect(record?.instructions).toContain('vault-cli wearables sources list')
    expect(record?.instructions).toContain('Wearable authorization failed')
    expect(record?.instructions).toContain(
      'Ordinary missing or stale data does not qualify',
    )
    expect(record?.instructions).not.toContain('roughly a week or more')
    expect(record?.instructions).toContain('action: connect')
    expect(record?.instructions).toContain('no connected device accounts, no live wearable, no recent manual logs')
    expect(record?.instructions).toContain(
      'Choose one primary conversational job',
    )
    expect(record?.instructions).toContain(
      'An official weather alert alone never clears the proactive send bar',
    )
    expect(record?.instructions).toContain(
      'Never infer an alert from raw weather, AQI, or Murph-defined thresholds',
    )
    expect(record?.instructions).toContain('Never restate single-day metric values')
    expect(record?.instructions).toContain('Proactive health outreach is not a report card')
    expect(record?.instructions).toContain(
      'Persona and tone preferences may shape warmth and phrasing',
    )
    expect(record?.instructions).toContain('Never use steps as a proxy for all exercise')
    expect(record?.instructions).toContain(
      'Never make Murph\'s tracking mismatch the user-facing takeaway',
    )
    expect(record?.instructions).toContain(
      '{"kind":"skip","privateSummary":"No weekly digest cleared the memorability bar."}',
    )
    for (const policyFragment of [
      'still-current, uncontradicted explicit active goal, plan, request, or member-chosen first step',
      'parked aspiration may support concise recognition or grounded interpretation, but not a recommendation, directive, evaluation, or implied commitment to continue',
      'Start with the engine-supplied committed recent conversation, then make targeted reads of active goals',
      'conservative pacing evidence rather than delivery proof',
      'A repeated emerging behavior can clear the bar',
      'One occurrence, generic congratulations, or merely restating the log does not clear it.',
      'do not silently convert it into a goal, reminder, check-in, plan, experiment, or accountability loop',
      'A negative-only digest clears the bar only when it addresses safety',
      'Motivation must be earned and specific',
      'never add one solely to provoke engagement',
      'Do not create or search a separate cross-automation outreach ledger for this pacing check.',
      'prefer bounded `vault-cli wearables activity list` date ranges',
    ]) {
      expect(record?.instructions).toContain(policyFragment)
    }
    expect(record?.instructions).not.toContain(
      "Tie behavioral feedback to the member's exact active goal or plan.",
    )
    expect(record?.instructions).not.toContain(
      'still-current, uncontradicted user-stated goal, intention, or plan',
    )
    expect(record?.instructions).not.toContain(
      'grounded interpretation, recommendation, or reason to continue',
    )

    const insightRecord = await showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      vaultRoot,
    })

    expect(insightRecord).toMatchObject({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      route: defaultRoute,
      slug: 'weekly-health-insight',
      status: 'active',
      title: 'Weekly health insight',
    })
    expectCronSchedule(insightRecord?.schedule)
    expect(insightRecord?.assistantTargetOverride).toEqual({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
    })
    expect(insightRecord?.tags).toContain('murph-managed:weekly-health-insight')
    expect(insightRecord?.tags).not.toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(insightRecord?.instructions).toContain('specific to this user')
    expect(insightRecord?.instructions).toContain('On this scheduled weekly run')
    expect(insightRecord?.instructions).not.toContain('Sunday at noon local time')
    expect(insightRecord?.instructions).not.toContain('assistant onboarding')
    expect(insightRecord?.instructions).not.toContain('14 days')
    expect(insightRecord?.instructions).toContain('knowledge show weekly-health-insights')
    expect(insightRecord?.instructions).toContain('Use `weekly-health-insights` as the dedupe ledger')
    expect(insightRecord?.instructions).toContain('Do not scan every wiki page')
    expect(insightRecord?.instructions).not.toContain('wearables patterns')
    expect(insightRecord?.instructions).not.toContain('personal-pattern-notifications')
    expect(insightRecord?.instructions).toContain('find zero or one useful')
    expect(insightRecord?.instructions).toContain('better to send nothing')
    expect(insightRecord?.instructions).toContain('knowledge append-section weekly-health-insights YYYY-MM-DD')
    expect(insightRecord?.instructions).toContain('section already exists')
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
    expect(insightRecord?.instructions).toContain('Then, only when the finding clears the bar')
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
    expect(insightRecord?.instructions).toContain('Never infer alcohol use from a bad night')
    expect(insightRecord?.instructions).toContain(
      'Do not send a weekly insight whose main point is that drinking or a late Friday/Saturday night hurt sleep or recovery',
    )
    expect(insightRecord?.instructions).not.toContain('rough portions, alcohol')
    expect(insightRecord?.instructions).not.toContain('drink count')
    expect(insightRecord?.instructions).not.toContain('alcohol plus travel day')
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
    expect(insightRecord?.instructions).toContain(
      'A plain behavioral decline—fewer steps, fewer workouts, later bedtimes, or less logging—is not an insight by itself.',
    )
    expect(insightRecord?.instructions).toContain(
      'Preserve useful uncomfortable physiological findings',
    )
    expect(insightRecord?.instructions).toContain(
      'Steps are not a substitute for exercise',
    )

    const improvementCoachRecord = await showAutomation({
      automationId: MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
      vaultRoot,
    })

    expect(improvementCoachRecord).toMatchObject({
      automationId: MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
      route: defaultRoute,
      schedule: { kind: 'cron', expression: '0 17 1 * *' },
      slug: 'monthly-improvement-coach',
      status: 'active',
      summary: 'A monthly check for one user-relevant health friction worth offering help with.',
      title: 'Monthly improvement coach',
    })
    expect(improvementCoachRecord?.assistantTargetOverride).toEqual({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
    })
    expect(improvementCoachRecord?.tags).toContain('murph-managed:monthly-improvement-coach')
    expect(improvementCoachRecord?.tags).not.toContain('murph-managed:weekly-improvement-coach')
    expect(improvementCoachRecord?.tags).not.toContain(ASSISTANT_REQUIRE_SEND_AUTOMATION_TAG)
    expect(improvementCoachRecord?.instructions).toContain(
      'An official weather alert alone never clears the proactive send bar',
    )
    expect(improvementCoachRecord?.instructions).toContain('knowledge show improvement-opportunities')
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
    expect(improvementCoachRecord?.instructions).toContain(
      'If it could reasonably read as scolding, disappointment, surveillance, a grade, or "you need to do better," it does not clear the send bar.',
    )

    await expect(showAutomation({
      automationId: MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
    await expect(showAutomation({
      automationId: MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
  })

  it('does not promote legacy managed routes when the current runtime route is a group', async () => {
    const vaultRoot = await createVaultRoot()
    const legacyGroupRoute = {
      channel: 'linq',
      deliverySource: null,
      deliveryTarget: 'legacy-group-chat',
      identityId: null,
      participantId: null,
      threadId: null,
    }
    const digestSeed = MURPH_MANAGED_AUTOMATIONS.find(
      (seed) => seed.automationId === MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
    )
    const insightSeed = MURPH_MANAGED_AUTOMATIONS.find(
      (seed) => seed.automationId === MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
    )
    if (!digestSeed || !insightSeed) {
      throw new Error('Expected the managed legacy route anchor seeds.')
    }

    await applyMurphManagedAutomations({
      defaultRoute: legacyGroupRoute,
      now: new Date('2026-07-10T12:00:00.000Z'),
      seeds: [digestSeed, insightSeed],
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute: {
        ...legacyGroupRoute,
        threadIsDirect: false,
      },
      now: new Date('2026-07-10T12:05:00.000Z'),
      vaultRoot,
    })).resolves.toMatchObject({ updated: 0 })

    for (const automationId of [
      MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
    ]) {
      const record = await showAutomation({ automationId, vaultRoot })
      expect(record?.route).toMatchObject(legacyGroupRoute)
      expect(record?.route).not.toHaveProperty('threadIsDirect')
    }
  })

  it('does not treat one explicitly retargeted managed route as legacy personal home proof', async () => {
    const vaultRoot = await createVaultRoot()
    const originalRoute = {
      channel: 'linq',
      deliverySource: null,
      deliveryTarget: 'original-home-chat',
      identityId: null,
      participantId: null,
      threadId: null,
    }
    const retargetedRoute = {
      ...originalRoute,
      deliveryTarget: 'user-selected-chat',
    }
    const digestSeed = MURPH_MANAGED_AUTOMATIONS.find(
      (seed) => seed.automationId === MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
    )
    if (!digestSeed) {
      throw new Error('Expected the managed weekly health digest seed.')
    }

    await applyMurphManagedAutomations({
      defaultRoute: originalRoute,
      now: new Date('2026-07-10T12:00:00.000Z'),
      seeds: [digestSeed],
      vaultRoot,
    })
    await patchAutomation({
      lookup: digestSeed.automationId,
      now: new Date('2026-07-10T12:01:00.000Z'),
      route: retargetedRoute,
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute: {
        ...originalRoute,
        deliveryTarget: 'current-home-chat',
        threadIsDirect: true,
      },
      now: new Date('2026-07-10T12:05:00.000Z'),
      vaultRoot,
    })).resolves.toMatchObject({ updated: 0 })

    await expect(showAutomation({
      automationId: digestSeed.automationId,
      vaultRoot,
    })).resolves.toMatchObject({ route: retargetedRoute })
  })

  it('does not count an archived managed route toward the two-anchor personal home proof', async () => {
    const vaultRoot = await createVaultRoot()
    const liveLegacyRoute = {
      channel: 'linq',
      deliverySource: null,
      deliveryTarget: 'live-legacy-chat',
      identityId: null,
      participantId: null,
      threadId: null,
    }
    const archivedLegacyRoute = {
      ...liveLegacyRoute,
      deliveryTarget: 'archived-legacy-chat',
    }
    const digestSeed = MURPH_MANAGED_AUTOMATIONS.find(
      (seed) => seed.automationId === MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
    )
    const insightSeed = MURPH_MANAGED_AUTOMATIONS.find(
      (seed) => seed.automationId === MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
    )
    if (!digestSeed || !insightSeed) {
      throw new Error('Expected the managed legacy route anchor seeds.')
    }

    await applyMurphManagedAutomations({
      defaultRoute: liveLegacyRoute,
      now: new Date('2026-07-10T12:00:00.000Z'),
      seeds: [digestSeed],
      vaultRoot,
    })
    await applyMurphManagedAutomations({
      defaultRoute: archivedLegacyRoute,
      now: new Date('2026-07-10T12:00:00.000Z'),
      seeds: [insightSeed],
      vaultRoot,
    })
    await patchAutomation({
      lookup: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      now: new Date('2026-07-10T12:01:00.000Z'),
      status: 'archived',
      vaultRoot,
    })
    for (const [automationId, slug, route] of [
      [
        'automation_01KZ0000000000000000000020',
        'live-target-user-reminder',
        liveLegacyRoute,
      ],
      [
        'automation_01KZ0000000000000000000021',
        'archived-target-user-reminder',
        archivedLegacyRoute,
      ],
    ] as const) {
      await upsertAutomation({
        automationId,
        continuityPolicy: 'fresh',
        instructions: 'Send the saved reminder.',
        now: new Date('2026-07-10T12:00:00.000Z'),
        route,
        schedule: { kind: 'dailyLocal', localTime: '09:00' },
        slug,
        status: 'active',
        summary: null,
        tags: ['assistant', 'scheduled'],
        title: slug,
        vaultRoot,
      })
    }

    await applyMurphManagedAutomations({
      defaultRoute: {
        ...liveLegacyRoute,
        deliveryTarget: 'current-home-chat',
        threadIsDirect: true,
      },
      now: new Date('2026-07-10T12:05:00.000Z'),
      vaultRoot,
    })

    for (const automationId of [
      MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      'automation_01KZ0000000000000000000020',
    ]) {
      const record = await showAutomation({ automationId, vaultRoot })
      expect(record?.route).toMatchObject(liveLegacyRoute)
      expect(record?.route).not.toHaveProperty('threadIsDirect')
    }
    for (const automationId of [
      MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      'automation_01KZ0000000000000000000021',
    ]) {
      const record = await showAutomation({ automationId, vaultRoot })
      expect(record?.route).toMatchObject(archivedLegacyRoute)
      expect(record?.route).not.toHaveProperty('threadIsDirect')
    }
    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toMatchObject({ status: 'archived' })
  })

  it('does not treat two bare managed records as personal-route authority', async () => {
    const vaultRoot = await createVaultRoot()
    const legacyHomeRoute = {
      channel: 'linq',
      deliverySource: null,
      deliveryTarget: 'legacy-home-chat',
      identityId: null,
      participantId: null,
      threadId: null,
    }
    const digestSeed = MURPH_MANAGED_AUTOMATIONS.find(
      (seed) => seed.automationId === MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
    )
    const insightSeed = MURPH_MANAGED_AUTOMATIONS.find(
      (seed) => seed.automationId === MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
    )
    if (!digestSeed || !insightSeed) {
      throw new Error('Expected the managed legacy route anchor seeds.')
    }

    await applyMurphManagedAutomations({
      defaultRoute: legacyHomeRoute,
      now: new Date('2026-07-10T12:00:00.000Z'),
      seeds: [digestSeed, insightSeed],
      vaultRoot,
    })
    await upsertAutomation({
      automationId: 'automation_01KZ0000000000000000000030',
      continuityPolicy: 'fresh',
      instructions: 'Send the saved reminder.',
      now: new Date('2026-07-10T12:01:00.000Z'),
      route: {
        ...legacyHomeRoute,
        threadIsDirect: true,
      },
      schedule: { kind: 'dailyLocal', localTime: '09:00' },
      slug: 'user-migrated',
      status: 'active',
      summary: null,
      tags: ['assistant', 'scheduled'],
      title: 'user-migrated',
      vaultRoot,
    })

    const currentHomeRoute = {
      ...legacyHomeRoute,
      deliveryTarget: 'current-home-chat',
      threadIsDirect: true,
    }
    await expect(applyMurphManagedAutomations({
      defaultRoute: currentHomeRoute,
      now: new Date('2026-07-10T12:05:00.000Z'),
      vaultRoot,
    })).resolves.toMatchObject({
      updated: 0,
    })

    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toMatchObject({
      route: {
        deliveryTarget: 'legacy-home-chat',
      },
    })
    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toMatchObject({
      route: {
        deliveryTarget: 'legacy-home-chat',
      },
    })
    await expect(applyMurphManagedAutomations({
      defaultRoute: currentHomeRoute,
      now: new Date('2026-07-10T12:10:00.000Z'),
      vaultRoot,
    })).resolves.toMatchObject({
      created: 0,
      updated: 0,
    })
  })

  it('creates only group room-model maintenance for a hosted group route', async () => {
    const vaultRoot = await createVaultRoot()
    const groupRoute = {
      ...defaultRoute,
      deliveryTarget: 'telegram-group-thread',
      threadId: 'telegram-group-thread',
      threadIsDirect: false,
    }

    await expect(applyMurphManagedAutomations({
      defaultRoute: groupRoute,
      now: new Date('2026-07-25T12:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
        EXA_API_KEY: 'fixture-exa-key',
      },
      vaultRoot,
    })).resolves.toEqual({
      created: 1,
      skipped: 0,
      updated: 0,
    })

    await expect(showAutomation({
      automationId: MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID,
      route: groupRoute,
      schedule: {
        kind: 'cron',
        expression: expect.stringMatching(/^\d{1,2} 4 \* \* 2,5$/u),
      },
      slug: 'group-room-model-consolidation',
      status: 'active',
    })
    await expect(showAutomation({
      automationId: MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
  })

  it('archives a persisted Sunday superlatives record during normal reconciliation', async () => {
    const vaultRoot = await createVaultRoot()
    const retiredAutomationId = 'automation_01K55N7S9X4Q2M6P8R3T0V1WYZ'
    const groupRoute = {
      ...defaultRoute,
      deliveryTarget: 'telegram-group-thread',
      threadId: 'telegram-group-thread',
      threadIsDirect: false,
    }
    await upsertAutomation({
      automationId: retiredAutomationId,
      continuityPolicy: 'fresh',
      instructions: 'Legacy group recap instructions.',
      route: groupRoute,
      schedule: { kind: 'cron', expression: '0 18 * * 0' },
      slug: 'group-sunday-superlatives',
      status: 'paused',
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Sunday group superlatives',
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute: groupRoute,
      now: new Date('2026-07-26T14:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
      },
      vaultRoot,
    })).resolves.toMatchObject({
      created: 1,
      updated: 1,
    })

    await expect(showAutomation({
      automationId: retiredAutomationId,
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: retiredAutomationId,
      status: 'archived',
    })
  })

  it('creates hosted overnight memory consolidation through the canonical automation registry', async () => {
    const vaultRoot = await createVaultRoot()

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      runtimeEnv: {
        [HOSTED_RUNTIME_PROCESS_ENV]: '1',
        EXA_API_KEY: 'fixture-exa-key',
      },
      vaultRoot,
    })).resolves.toEqual({
      created: 6,
      skipped: 0,
      updated: 0,
    })

    await expect(showAutomation({
      automationId: MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
      assistantTargetOverride: {
        reasoningEffort: 'medium',
      },
      continuityPolicy: 'fresh',
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: expect.stringMatching(/^\d{1,2} 3 \* \* 1,3,5$/u),
      },
      slug: 'overnight-memory-consolidation',
      status: 'active',
      tags: expect.arrayContaining([
        'murph-managed:overnight-memory-consolidation',
        'runtime-maintenance',
      ]),
      title: 'Overnight memory consolidation',
    })
    const automation = await showAutomation({
      automationId: MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
      vaultRoot,
    })
    if (automation === null) {
      throw new Error('Expected overnight memory consolidation automation')
    }
    expect(automation.instructions).toContain(
      'engine-supplied "Conversation evidence" section',
    )
    expect(automation.instructions).toContain(
      'bounded committed user and assistant conversation messages from the last 7 days',
    )
    expect(automation.instructions).toContain('supplied conversation evidence')
    expect(automation.instructions).toContain(
      '`murph.member_memory` with `action="show"`',
    )
    expect(automation.instructions).toContain(
      'Do not use the shell or read transcript files, session storage',
    )
    expect(automation.instructions).toContain('Do not save assistant speculation')
  })

  it('creates health automations and onboarding follow-up for hosted email without a local sender identity', async () => {
    const vaultRoot = await createVaultRoot()
    await startAssistantOnboarding({
      startedAt: '2026-06-09T12:00:00.000Z',
      vault: vaultRoot,
    })
    const hostedEmailTarget = serializeHostedEmailThreadTarget({
      subject: 'Hosted reminder',
      to: ['member@example.test'],
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute: {
        channel: 'email',
        deliveryTarget: hostedEmailTarget,
        identityId: 'hid_email_identity',
        participantId: null,
        threadId: null,
        threadIsDirect: true,
      },
      now: new Date('2026-06-09T12:00:00.000Z'),
      routeValidationProfile: 'hosted',
      vaultRoot,
    })).resolves.toEqual({
      created: 5,
      skipped: 0,
      updated: 0,
    })

    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toMatchObject({
      route: {
        channel: 'email',
        deliveryTarget: hostedEmailTarget,
        identityId: 'hid_email_identity',
        participantId: null,
        threadId: null,
      },
      slug: 'weekly-health-digest',
      status: 'active',
    })
    await expect(showAutomation({
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      vaultRoot,
    })).resolves.toMatchObject({
      route: {
        channel: 'email',
        deliveryTarget: hostedEmailTarget,
        threadIsDirect: true,
      },
      status: 'active',
    })
    await expect(showAutomation({
      slug: 'onboarding-early-stall-check-in',
      vaultRoot,
    })).resolves.toMatchObject({
      route: { channel: 'email', deliveryTarget: hostedEmailTarget, threadIsDirect: true },
      schedule: { kind: 'at', at: '2026-06-09T12:15:00.000Z' },
      activeUntil: '2026-06-09T12:30:00.000Z',
      status: 'active',
    })
  })

  it('creates over a Linq participant route with a Linq delivery source, preserving deliverySource', async () => {
    const vaultRoot = await createVaultRoot()
    const linqParticipantRoute = {
      channel: 'linq',
      deliverySource: {
        fromPhoneNumber: '+15550001111',
        kind: 'linq' as const,
      },
      deliveryTarget: null,
      identityId: 'hid_linq_identity_participant',
      participantId: '+15550002222',
      threadId: null,
    }

    await expect(applyMurphManagedAutomations({
      defaultRoute: linqParticipantRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })

    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toMatchObject({
      route: linqParticipantRoute,
      status: 'active',
    })
    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toMatchObject({
      route: linqParticipantRoute,
      status: 'active',
    })
  })

  it('skips creation for a Linq participant route without a Linq delivery source', async () => {
    const vaultRoot = await createVaultRoot()

    await expect(applyMurphManagedAutomations({
      defaultRoute: {
        channel: 'linq',
        deliverySource: null,
        deliveryTarget: null,
        identityId: 'hid_linq_identity_participant',
        participantId: '+15550002222',
        threadId: null,
      },
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 0,
      skipped: 3,
      updated: 0,
    })

    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
  })

  it('is idempotent against the persisted record: a second apply writes nothing', async () => {
    const vaultRoot = await createVaultRoot()

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })

    // Guards against seed/persistence normalization drift (trimming, markdown
    // round-tripping, tag dedup order): the persisted record must compare
    // equal to the seed so background wakes never rewrite it.
    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 0,
      skipped: 3,
      updated: 0,
    })
  })

  it('does not create onboarding follow-up during managed automation maintenance', async () => {
    const vaultRoot = await createVaultRoot()

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })

    await expect(showAutomation({
      slug: 'finish-onboarding-followup',
      vaultRoot,
    })).resolves.toBeNull()
  })

  it.each(['active', 'paused'] as const)(
    'bounds the historical recurring %s onboarding follow-up without changing route or status',
    async (status) => {
      const vaultRoot = await createVaultRoot()
      const existingRoute = {
        channel: 'linq' as const,
        deliveryTarget: 'existing-onboarding-thread',
        identityId: 'existing-onboarding-identity',
        participantId: null,
        threadId: null,
      }

      await upsertAutomation({
        automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FC',
        continuityPolicy: historicalRecurringOnboardingFollowupDefinition.continuityPolicy,
        instructions: historicalRecurringOnboardingFollowupDefinition.instructions,
        now: new Date('2026-06-23T12:00:00.000Z'),
        route: existingRoute,
        schedule: {
          kind: 'dailyLocal',
          localTime: '13:30',
        },
        slug: 'finish-onboarding-followup',
        status,
        summary: historicalRecurringOnboardingFollowupDefinition.summary,
        tags: [...historicalRecurringOnboardingFollowupDefinition.tags],
        title: historicalRecurringOnboardingFollowupDefinition.title,
        vaultRoot,
      })

      await expect(applyMurphManagedAutomations({
        defaultRoute,
        now: new Date('2026-06-23T13:00:00.000Z'),
        vaultRoot,
      })).resolves.toEqual({
        created: 3,
        skipped: 0,
        updated: 1,
      })

      await expect(showAutomation({
        automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FC',
        vaultRoot,
      })).resolves.toMatchObject({
        activeUntil: '2026-06-26T15:00:00.000Z',
        automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FC',
        continuityPolicy: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.continuityPolicy,
        instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
        route: existingRoute,
        schedule: {
          localTime: expect.stringMatching(
            /^(?:13:[3-5]\d|14:[0-2]\d)$/u,
          ),
          kind: 'dailyLocal',
        },
        slug: 'finish-onboarding-followup',
        status,
        summary: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.summary,
        tags: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags,
        title: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.title,
      })
    },
  )

  it('expands PR 1203\'s exact one-shot fingerprint into the same anchored three-day window', async () => {
    const vaultRoot = await createVaultRoot()
    const automationId = 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FG'
    const diagnostics: MurphOnboardingFollowupDiagnostic[] = []

    await upsertAutomation({
      activeUntil: '2026-06-24T15:00:00.000Z',
      automationId,
      continuityPolicy:
        immediatePreviousOneshotOnboardingFollowupDefinition.continuityPolicy,
      instructions: immediatePreviousOneshotOnboardingFollowupDefinition.instructions,
      now: new Date('2026-06-23T12:00:00.000Z'),
      route: defaultRoute,
      schedule: {
        at: '2026-06-24T14:00:00.000Z',
        kind: 'at',
      },
      slug: immediatePreviousOneshotOnboardingFollowupDefinition.slug,
      status: 'active',
      summary: immediatePreviousOneshotOnboardingFollowupDefinition.summary,
      tags: [...immediatePreviousOneshotOnboardingFollowupDefinition.tags],
      title: immediatePreviousOneshotOnboardingFollowupDefinition.title,
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:00:00.000Z'),
      onOnboardingFollowupDiagnostic(diagnostic) {
        diagnostics.push(diagnostic)
      },
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 1,
    })
    await expect(showAutomation({ automationId, vaultRoot })).resolves.toMatchObject({
      activeUntil: '2026-06-26T15:00:00.000Z',
      schedule: {
        kind: 'dailyLocal',
      },
      status: 'active',
    })
    expect(diagnostics).toEqual([
      expect.objectContaining({
        action: 'migrated_three_day_window',
        activeUntil: '2026-06-26T15:00:00.000Z',
        firstOccurrenceAt: '2026-06-24T14:00:00.000Z',
        onboardingStateSource: 'default_missing',
        onboardingStateStatus: 'open',
        opportunityDays: 3,
        previousScheduleKind: 'at',
        scheduleKind: 'dailyLocal',
      }),
    ])
  })

  it('preserves the signup schedule minute and pending first occurrence without a redundant reconciliation write', async () => {
    const vaultRoot = await createVaultRoot()
    const vault = await loadVault({ vaultRoot })
    const vaultStableKey = vault.metadata.vaultId ?? 'vault-fallback'
    const vaultSchedule = resolveMurphOnboardingFollowupSchedule(vaultStableKey)
    let memberStableKey = 'synthetic-member-schedule-0'
    let memberSchedule = resolveMurphOnboardingFollowupSchedule(memberStableKey)
    for (
      let suffix = 1;
      memberSchedule.localTime === vaultSchedule.localTime;
      suffix += 1
    ) {
      memberStableKey = `synthetic-member-schedule-${suffix}`
      memberSchedule = resolveMurphOnboardingFollowupSchedule(memberStableKey)
    }

    const seeded = await upsertAssistantCronAutomation({
      firstOccurrenceActiveDayCount:
        MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.opportunityDays,
      firstOccurrenceActiveUntilLocalTime:
        MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.activeUntilLocalTime,
      firstOccurrencePolicy: 'after-current-local-day',
      instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
      now: new Date('2026-06-23T12:00:00.000Z'),
      route: defaultRoute,
      schedule: memberSchedule,
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      summary: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.summary,
      tags: [...MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags],
      title: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.title,
      vault: vaultRoot,
    })
    if (!seeded) {
      throw new Error('Expected the signup follow-up to be seeded.')
    }
    const firstOccurrenceAt = seeded.state.nextRunAt
    expect(firstOccurrenceAt).not.toBeNull()

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })

    await expect(showAutomation({
      automationId: seeded.jobId,
      vaultRoot,
    })).resolves.toMatchObject({
      schedule: memberSchedule,
    })
    const runtimeStore = await assistantCronRuntimeState
      .readAssistantCronCanonicalRuntimeStore(resolveAssistantStatePaths(vaultRoot))
    expect(
      assistantCronRuntimeState.findAssistantCronCanonicalRuntimeRecord(
        runtimeStore,
        seeded.jobId,
      )?.state.pendingOccurrenceAt,
    ).toBe(firstOccurrenceAt)
  })

  it('archives an expired exact PR 1203 one-shot instead of restarting its window', async () => {
    const vaultRoot = await createVaultRoot()
    const automationId = 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FK'
    await upsertAutomation({
      activeUntil: '2026-06-02T15:00:00.000Z',
      automationId,
      continuityPolicy:
        immediatePreviousOneshotOnboardingFollowupDefinition.continuityPolicy,
      instructions: immediatePreviousOneshotOnboardingFollowupDefinition.instructions,
      now: new Date('2026-06-01T12:00:00.000Z'),
      route: defaultRoute,
      schedule: {
        at: '2026-06-02T14:00:00.000Z',
        kind: 'at',
      },
      slug: immediatePreviousOneshotOnboardingFollowupDefinition.slug,
      status: 'active',
      summary: immediatePreviousOneshotOnboardingFollowupDefinition.summary,
      tags: [...immediatePreviousOneshotOnboardingFollowupDefinition.tags],
      title: immediatePreviousOneshotOnboardingFollowupDefinition.title,
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toMatchObject({ updated: 1 })
    await expect(showAutomation({ automationId, vaultRoot })).resolves.toMatchObject({
      status: 'archived',
    })
  })

  it('recovers a partially staged PR 1203 migration through normal managed reconciliation', async () => {
    const vaultRoot = await createVaultRoot()
    const automationId = 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FJ'

    await upsertAutomation({
      activeUntil: '2026-06-24T15:00:00.000Z',
      automationId,
      continuityPolicy:
        immediatePreviousOneshotOnboardingFollowupDefinition.continuityPolicy,
      instructions: immediatePreviousOneshotOnboardingFollowupDefinition.instructions,
      now: new Date('2026-06-23T12:00:00.000Z'),
      route: defaultRoute,
      schedule: {
        at: '2026-06-24T14:00:00.000Z',
        kind: 'at',
      },
      slug: immediatePreviousOneshotOnboardingFollowupDefinition.slug,
      status: 'active',
      summary: immediatePreviousOneshotOnboardingFollowupDefinition.summary,
      tags: [...immediatePreviousOneshotOnboardingFollowupDefinition.tags],
      title: immediatePreviousOneshotOnboardingFollowupDefinition.title,
      vaultRoot,
    })

    const writeSpy = vi.spyOn(
      assistantCronRuntimeState,
      'writeAssistantCronCanonicalRuntimeStore',
    )
    try {
      writeSpy.mockRejectedValueOnce(new Error('state store unavailable'))
      await expect(applyMurphManagedAutomations({
        defaultRoute,
        now: new Date('2026-06-23T13:00:00.000Z'),
        vaultRoot,
      })).rejects.toThrow('state store unavailable')
    } finally {
      writeSpy.mockRestore()
    }

    await expect(showAutomation({ automationId, vaultRoot })).resolves.toMatchObject({
      activeUntil: '2026-06-26T15:00:00.000Z',
      instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
      schedule: {
        at: '2026-06-24T14:00:00.000Z',
        kind: 'at',
      },
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:05:00.000Z'),
      vaultRoot,
    })).resolves.toMatchObject({ updated: 1 })

    await expect(showAutomation({ automationId, vaultRoot })).resolves.toMatchObject({
      activeUntil: '2026-06-26T15:00:00.000Z',
      schedule: { kind: 'dailyLocal' },
    })
    const runtimeStore = await assistantCronRuntimeState
      .readAssistantCronCanonicalRuntimeStore(resolveAssistantStatePaths(vaultRoot))
    expect(
      assistantCronRuntimeState.findAssistantCronCanonicalRuntimeRecord(
        runtimeStore,
        automationId,
      )?.state.pendingOccurrenceAt,
    ).toBe('2026-06-24T14:00:00.000Z')
  })

  it('archives an established predecessor after its original three-day window', async () => {
    const vaultRoot = await createVaultRoot()
    const automationId = 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FH'
    const diagnostics: MurphOnboardingFollowupDiagnostic[] = []

    await upsertAutomation({
      automationId,
      continuityPolicy: historicalRecurringOnboardingFollowupDefinition.continuityPolicy,
      instructions: historicalRecurringOnboardingFollowupDefinition.instructions,
      now: new Date('2026-06-01T12:00:00.000Z'),
      route: defaultRoute,
      schedule: {
        kind: 'dailyLocal',
        localTime: '13:30',
      },
      slug: historicalRecurringOnboardingFollowupDefinition.slug,
      status: 'active',
      summary: historicalRecurringOnboardingFollowupDefinition.summary,
      tags: [...historicalRecurringOnboardingFollowupDefinition.tags],
      title: historicalRecurringOnboardingFollowupDefinition.title,
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:00:00.000Z'),
      onOnboardingFollowupDiagnostic(diagnostic) {
        diagnostics.push(diagnostic)
      },
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 1,
    })
    await expect(showAutomation({ automationId, vaultRoot })).resolves.toMatchObject({
      status: 'archived',
    })
    expect(diagnostics).toEqual([
      expect.objectContaining({
        action: 'archived_window_elapsed',
        activeUntil: '2026-06-04T15:00:00.000Z',
        onboardingStateSource: 'default_missing',
        onboardingStateStatus: 'open',
        opportunityDays: 3,
        previousScheduleKind: 'dailyLocal',
        scheduleKind: 'dailyLocal',
      }),
    ])
  })

  it('restores the finite shape after a PR 1203 writer overwrites it', async () => {
    const vaultRoot = await createVaultRoot()
    const automationId = 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FD'

    await upsertAutomation({
      activeUntil: '2026-06-26T15:00:00.000Z',
      automationId,
      continuityPolicy: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.continuityPolicy,
      instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
      now: new Date('2026-06-23T12:00:00.000Z'),
      route: defaultRoute,
      schedule: {
        kind: 'dailyLocal',
        localTime: '14:00',
      },
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      status: 'active',
      summary: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.summary,
      tags: [...MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags],
      title: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.title,
      vaultRoot,
    })
    await upsertAutomation({
      activeUntil: '2026-06-24T15:00:00.000Z',
      automationId,
      continuityPolicy:
        immediatePreviousOneshotOnboardingFollowupDefinition.continuityPolicy,
      instructions: immediatePreviousOneshotOnboardingFollowupDefinition.instructions,
      now: new Date('2026-06-23T12:30:00.000Z'),
      route: defaultRoute,
      schedule: {
        at: '2026-06-24T14:00:00.000Z',
        kind: 'at',
      },
      slug: immediatePreviousOneshotOnboardingFollowupDefinition.slug,
      status: 'active',
      summary: immediatePreviousOneshotOnboardingFollowupDefinition.summary,
      tags: [...immediatePreviousOneshotOnboardingFollowupDefinition.tags],
      title: immediatePreviousOneshotOnboardingFollowupDefinition.title,
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 1,
    })
    await expect(showAutomation({
      automationId,
      vaultRoot,
    })).resolves.toMatchObject({
      activeUntil: '2026-06-26T15:00:00.000Z',
      automationId,
      instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
      schedule: {
        localTime: '14:00',
        kind: 'dailyLocal',
      },
      status: 'active',
      summary: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.summary,
      tags: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags,
      title: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.title,
    })
  })

  it('does not migrate an edited PR 1203 one-shot fingerprint', async () => {
    const vaultRoot = await createVaultRoot()
    const automationId = 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FE'

    await upsertAutomation({
      automationId,
      continuityPolicy:
        immediatePreviousOneshotOnboardingFollowupDefinition.continuityPolicy,
      instructions: immediatePreviousOneshotOnboardingFollowupDefinition.instructions,
      now: new Date('2026-06-23T12:00:00.000Z'),
      route: defaultRoute,
      schedule: {
        at: '2026-06-24T14:00:00.000Z',
        kind: 'at',
      },
      slug: immediatePreviousOneshotOnboardingFollowupDefinition.slug,
      status: 'active',
      summary: immediatePreviousOneshotOnboardingFollowupDefinition.summary,
      tags: [...immediatePreviousOneshotOnboardingFollowupDefinition.tags],
      title: `${immediatePreviousOneshotOnboardingFollowupDefinition.title} edited`,
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })
    await expect(showAutomation({
      automationId,
      vaultRoot,
    })).resolves.toMatchObject({
      activeUntil: null,
      instructions: immediatePreviousOneshotOnboardingFollowupDefinition.instructions,
      schedule: {
        at: '2026-06-24T14:00:00.000Z',
        kind: 'at',
      },
      title: `${immediatePreviousOneshotOnboardingFollowupDefinition.title} edited`,
    })
  })

  it('does not migrate a historical recurring predecessor with a user-edited schedule', async () => {
    const vaultRoot = await createVaultRoot()
    const automationId = 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FF'

    await upsertAutomation({
      automationId,
      continuityPolicy: historicalRecurringOnboardingFollowupDefinition.continuityPolicy,
      instructions: historicalRecurringOnboardingFollowupDefinition.instructions,
      now: new Date('2026-06-23T12:00:00.000Z'),
      route: defaultRoute,
      schedule: {
        kind: 'dailyLocal',
        localTime: '13:30',
      },
      slug: historicalRecurringOnboardingFollowupDefinition.slug,
      status: 'active',
      summary: historicalRecurringOnboardingFollowupDefinition.summary,
      tags: [...historicalRecurringOnboardingFollowupDefinition.tags],
      title: historicalRecurringOnboardingFollowupDefinition.title,
      vaultRoot,
    })
    await patchAutomation({
      lookup: automationId,
      now: new Date('2026-06-23T12:30:00.000Z'),
      schedule: {
        kind: 'dailyLocal',
        localTime: '08:00',
      },
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 0,
    })
    await expect(showAutomation({
      automationId,
      vaultRoot,
    })).resolves.toMatchObject({
      activeUntil: null,
      instructions: historicalRecurringOnboardingFollowupDefinition.instructions,
      schedule: {
        kind: 'dailyLocal',
        localTime: '08:00',
      },
      title: historicalRecurringOnboardingFollowupDefinition.title,
    })
  })

  it('archives the managed onboarding follow-up after onboarding completes', async () => {
    const vaultRoot = await createVaultRoot()
    await upsertAutomation({
      automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FB',
      continuityPolicy: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.continuityPolicy,
      instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
      now: new Date('2026-06-23T12:00:00.000Z'),
      route: defaultRoute,
      schedule: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.schedule,
      slug: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.slug,
      status: 'active',
      summary: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.summary,
      tags: [...MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags],
      title: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.title,
      vaultRoot,
    })
    await completeAssistantOnboarding({
      completedAt: '2026-06-23T12:30:00.000Z',
      reason: 'user_answered',
      vault: vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 4,
      skipped: 0,
      updated: 1,
    })
    await expect(showAutomation({
      automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FB',
      vaultRoot,
    })).resolves.toMatchObject({
      status: 'archived',
    })
  })

  it('archives the PR 1203 predecessor after onboarding completes', async () => {
    const vaultRoot = await createVaultRoot()
    const automationId = 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FC'
    await upsertAutomation({
      automationId,
      continuityPolicy:
        immediatePreviousOneshotOnboardingFollowupDefinition.continuityPolicy,
      instructions: immediatePreviousOneshotOnboardingFollowupDefinition.instructions,
      now: new Date('2026-06-23T12:00:00.000Z'),
      route: defaultRoute,
      schedule: {
        at: '2026-06-24T13:30:00.000Z',
        kind: 'at',
      },
      slug: immediatePreviousOneshotOnboardingFollowupDefinition.slug,
      status: 'active',
      summary: immediatePreviousOneshotOnboardingFollowupDefinition.summary,
      tags: [...immediatePreviousOneshotOnboardingFollowupDefinition.tags],
      title: immediatePreviousOneshotOnboardingFollowupDefinition.title,
      vaultRoot,
    })
    await completeAssistantOnboarding({
      completedAt: '2026-06-23T12:30:00.000Z',
      reason: 'user_answered',
      vault: vaultRoot,
    })

    await applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:00:00.000Z'),
      vaultRoot,
    })

    await expect(showAutomation({ automationId, vaultRoot })).resolves.toMatchObject({
      status: 'archived',
    })
  })

  it('migrates the original unmarked onboarding follow-up seed', async () => {
    const vaultRoot = await createVaultRoot()

    await upsertAutomation({
      automationId: 'automation_01KCM5T5J4VB7D63T0Y29Q6R7A',
      continuityPolicy: 'preserve',
      instructions: legacyOnboardingFollowupInstructions,
      now: new Date('2026-06-23T12:00:00.000Z'),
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
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-23T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 1,
    })

    await expect(showAutomation({
      automationId: 'automation_01KCM5T5J4VB7D63T0Y29Q6R7A',
      vaultRoot,
    })).resolves.toMatchObject({
      activeUntil: '2026-06-26T15:00:00.000Z',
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

  it.each(onboardingFollowupPredecessorDefinitions)(
    'leaves the exact $label predecessor unchanged when onboarding authority is unreadable',
    async ({ definition, schedule }) => {
      const vaultRoot = await createVaultRoot()
      const created = await upsertAutomation({
        continuityPolicy: definition.continuityPolicy,
        instructions: definition.instructions,
        now: new Date('2026-04-08T15:00:00.000Z'),
        route: defaultRoute,
        schedule,
        slug: definition.slug,
        status: 'active',
        summary: definition.summary,
        tags: [...definition.tags],
        title: definition.title,
        vaultRoot,
      })
      const onboardingStatePath = resolveAssistantOnboardingStatePath(vaultRoot)
      await mkdir(dirname(onboardingStatePath), { recursive: true })
      await writeFile(onboardingStatePath, '{ invalid onboarding json', 'utf8')

      await expect(applyMurphManagedAutomations({
        defaultRoute,
        now: new Date('2026-04-09T18:29:05.000Z'),
        vaultRoot,
      })).rejects.toMatchObject({
        reason: 'invalid-json',
      })

      await expect(showAutomation({
        automationId: created.record.automationId,
        vaultRoot,
      })).resolves.toMatchObject({
        instructions: definition.instructions,
        schedule,
        status: 'active',
        updatedAt: created.record.updatedAt,
      })

      await rm(onboardingStatePath)
      await applyMurphManagedAutomations({
        defaultRoute,
        now: new Date('2026-04-09T18:29:05.000Z'),
        vaultRoot,
      })

      await expect(showAutomation({
        automationId: created.record.automationId,
        vaultRoot,
      })).resolves.toMatchObject({
        activeUntil: expect.any(String),
        continuityPolicy: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.continuityPolicy,
        instructions: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.instructions,
        schedule: expect.objectContaining({
          kind: 'dailyLocal',
        }),
        status: 'active',
        summary: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.summary,
        tags: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.tags,
        title: MURPH_ONBOARDING_FOLLOWUP_AUTOMATION.title,
      })
    },
  )

  it('updates an existing weekly health insight without rewriting its schedule', async () => {
    const vaultRoot = await createVaultRoot()
    const existingRoute = {
      channel: 'telegram' as const,
      deliveryTarget: 'existing-thread',
      identityId: null,
      participantId: null,
      threadId: null,
    }

    await upsertAutomation({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      continuityPolicy: 'preserve',
      instructions: 'Each Wednesday at 6:00 PM local time, look for one old finding.',
      now: new Date('2026-06-09T12:00:00.000Z'),
      route: existingRoute,
      schedule: {
        kind: 'cron',
        expression: '0 18 * * 3',
      },
      slug: 'weekly-health-insight',
      status: 'active',
      summary: 'Old weekly insight.',
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Weekly health insight',
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 2,
      skipped: 0,
      updated: 1,
    })

    const insightRecord = await showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      vaultRoot,
    })

    expect(insightRecord).toMatchObject({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      route: existingRoute,
      slug: 'weekly-health-insight',
      status: 'active',
      summary: 'A weekly scout for one non-obvious personal health/body finding.',
      title: 'Weekly health insight',
    })
    expect(insightRecord?.schedule).toEqual({
      kind: 'cron',
      expression: '0 18 * * 3',
    })
    expect(insightRecord?.instructions).toContain('On this scheduled weekly run')
    expect(insightRecord?.instructions).not.toContain('Sunday at noon local time')
    expect(insightRecord?.instructions).not.toContain('6:00 PM local time')
  })

  it('archives an existing product-note automation after retirement', async () => {
    const vaultRoot = await createVaultRoot()

    await upsertAutomation({
      automationId: MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
      continuityPolicy: 'preserve',
      instructions: 'Send the old weekly product update.',
      now: new Date('2026-06-09T12:00:00.000Z'),
      route: defaultRoute,
      schedule: {
        kind: 'cron',
        expression: '30 12 * * 5',
      },
      slug: 'weekly-product-updates',
      status: 'active',
      summary: 'Old weekly product updates.',
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Weekly product updates',
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 3,
      skipped: 0,
      updated: 1,
    })

    const retiredProductNotes = await showAutomation({
      automationId: MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
      vaultRoot,
    })

    expect(retiredProductNotes).toMatchObject({
      automationId: MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
      route: defaultRoute,
      slug: 'weekly-product-updates',
      status: 'archived',
      summary: 'Old weekly product updates.',
      title: 'Weekly product updates',
    })
  })

  it('migrates the deployed weekly improvement coach in place to monthly', async () => {
    const vaultRoot = await createVaultRoot()
    const existingRoute = {
      channel: 'telegram' as const,
      deliveryTarget: 'existing-improvement-thread',
      identityId: null,
      participantId: null,
      threadId: null,
    }

    await upsertAutomation({
      automationId: MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
      continuityPolicy: 'fresh',
      instructions: 'Run the deployed weekly improvement coach.',
      now: new Date('2026-06-09T12:00:00.000Z'),
      route: existingRoute,
      schedule: {
        kind: 'cron',
        expression: '0 17 * * 2',
      },
      slug: 'weekly-improvement-coach',
      status: 'active',
      summary: 'A weekly check for one clearly actionable health improvement worth working on.',
      tags: ['murph-managed:weekly-improvement-coach'],
      title: 'Weekly improvement coach',
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 2,
      skipped: 0,
      updated: 1,
    })

    const migrated = await showAutomation({
      automationId: MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
      vaultRoot,
    })

    expect(migrated).toMatchObject({
      automationId: MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
      assistantTargetOverride: {
        model: 'gpt-6.2-sol',
        reasoningEffort: 'high',
      },
      route: existingRoute,
      schedule: {
        kind: 'cron',
        expression: '0 17 1 * *',
      },
      slug: 'weekly-improvement-coach',
      status: 'active',
      summary: 'A monthly check for one user-relevant health friction worth offering help with.',
      title: 'Monthly improvement coach',
    })
    expect(migrated?.tags).toContain('murph-managed:monthly-improvement-coach')
    expect(migrated?.tags).not.toContain('murph-managed:weekly-improvement-coach')
    expect(migrated?.instructions).toContain('On this scheduled monthly run')
    await expect(showAutomation({
      slug: 'weekly-improvement-coach',
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
      route: existingRoute,
    })
    await expect(showAutomation({
      slug: 'monthly-improvement-coach',
      vaultRoot,
    })).resolves.toBeNull()
  })

  it('preserves a device-activity trigger on an existing weekly health insight', async () => {
    const vaultRoot = await createVaultRoot()
    const existingRoute = {
      channel: 'telegram' as const,
      deliveryTarget: 'existing-thread',
      identityId: null,
      participantId: null,
      threadId: null,
    }
    const deviceActivitySchedule = {
      after: '2026-06-09T12:00:00.000Z',
      activityKind: 'workout',
      kind: 'deviceActivity' as const,
      source: 'whoop' as const,
    }

    await upsertAutomation({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      continuityPolicy: 'preserve',
      instructions: 'After my next workout, look for one old finding.',
      now: new Date('2026-06-09T12:00:00.000Z'),
      route: existingRoute,
      schedule: deviceActivitySchedule,
      slug: 'weekly-health-insight',
      status: 'active',
      summary: 'Old weekly insight.',
      tags: ['assistant', 'scheduled', 'murph-managed'],
      title: 'Weekly health insight',
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T13:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 2,
      skipped: 0,
      updated: 1,
    })

    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toMatchObject({
      instructions: expect.stringContaining('On this scheduled weekly run'),
      schedule: deviceActivitySchedule,
    })
  })

  it('does not overwrite a user automation that already owns the managed slug', async () => {
    const vaultRoot = await createVaultRoot()
    const userAutomation = await upsertAutomation({
      automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3F8',
      continuityPolicy: 'preserve',
      instructions: 'Keep this user-owned automation prompt.',
      now: new Date('2026-06-09T12:00:00.000Z'),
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
      vaultRoot,
    })
    const userInsightAutomation = await upsertAutomation({
      automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3F9',
      continuityPolicy: 'preserve',
      instructions: 'Keep this user-owned insight prompt.',
      now: new Date('2026-06-09T12:00:00.000Z'),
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
      vaultRoot,
    })
    const userResearchScoutAutomation = await upsertAutomation({
      automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FA',
      continuityPolicy: 'preserve',
      instructions: 'Keep this user-owned research scout prompt.',
      now: new Date('2026-06-09T12:00:00.000Z'),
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
      vaultRoot,
    })
    const userImprovementCoachAutomation = await upsertAutomation({
      automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FG',
      continuityPolicy: 'preserve',
      instructions: 'Keep this user-owned improvement coach prompt.',
      now: new Date('2026-06-09T12:00:00.000Z'),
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
      vaultRoot,
    })
    const userProductUpdatesAutomation = await upsertAutomation({
      automationId: 'automation_01JNW7YJ7MNE7M9Q2QWQK4Z3FB',
      continuityPolicy: 'preserve',
      instructions: 'Keep this user-owned product update prompt.',
      now: new Date('2026-06-09T12:00:00.000Z'),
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
      vaultRoot,
    })

    await expect(applyMurphManagedAutomations({
      defaultRoute,
      now: new Date('2026-06-09T12:00:00.000Z'),
      vaultRoot,
    })).resolves.toEqual({
      created: 0,
      skipped: 3,
      updated: 0,
    })

    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
    await expect(showAutomation({
      automationId: MURPH_WEEKLY_HEALTH_INSIGHT_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
    await expect(showAutomation({
      automationId: MURPH_RETIRED_RESEARCH_SCOUT_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
    await expect(showAutomation({
      automationId: MURPH_MONTHLY_IMPROVEMENT_COACH_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
    await expect(showAutomation({
      automationId: MURPH_RETIRED_WEEKLY_PRODUCT_UPDATES_AUTOMATION_ID,
      vaultRoot,
    })).resolves.toBeNull()
    await expect(showAutomation({
      automationId: userAutomation.record.automationId,
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: userAutomation.record.automationId,
      instructions: 'Keep this user-owned automation prompt.',
      slug: 'weekly-health-digest',
      tags: ['user'],
      title: 'My weekly health digest',
    })
    await expect(showAutomation({
      automationId: userInsightAutomation.record.automationId,
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: userInsightAutomation.record.automationId,
      instructions: 'Keep this user-owned insight prompt.',
      slug: 'weekly-health-insight',
      tags: ['user'],
      title: 'My weekly health insight',
    })
    await expect(showAutomation({
      automationId: userResearchScoutAutomation.record.automationId,
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: userResearchScoutAutomation.record.automationId,
      instructions: 'Keep this user-owned research scout prompt.',
      slug: 'weekly-health-research-scout',
      tags: ['user'],
      title: 'My weekly research scout',
    })
    await expect(showAutomation({
      automationId: userImprovementCoachAutomation.record.automationId,
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: userImprovementCoachAutomation.record.automationId,
      instructions: 'Keep this user-owned improvement coach prompt.',
      slug: 'weekly-improvement-coach',
      tags: ['user'],
      title: 'My improvement coach',
    })
    await expect(showAutomation({
      automationId: userProductUpdatesAutomation.record.automationId,
      vaultRoot,
    })).resolves.toMatchObject({
      automationId: userProductUpdatesAutomation.record.automationId,
      instructions: 'Keep this user-owned product update prompt.',
      slug: 'weekly-product-updates',
      tags: ['user'],
      title: 'My product updates',
    })
  })
})


describe('morning Journal spread cadence through core and cron projection', () => {
  it.each(['unrun', 'yesterday', 'consumed', 'expired', 'pending'] as const)(
    'preserves the local-day occurrence when the old slot is %s', async (state) => {
      const vaultRoot = await createVaultRoot()
      const vault = await loadVault({ vaultRoot })
      await writeFile(join(vaultRoot, vault.layout.metadata), JSON.stringify({
        ...vault.metadata,
        vaultId: 'vault_01JNV40W8VFYQ2H7CMJY5A9R4K',
        timezone: 'America/New_York',
      }))
      const seed = MURPH_MANAGED_AUTOMATIONS.find((entry) => entry.automationId === MURPH_JOURNAL_CONNECTED_CONTEXT_MORNING_AUTOMATION_ID)!
      const previousDay = new Date('2026-11-16T12:00:00.000Z')
      const now = new Date('2026-11-17T13:05:00.000Z') // 08:05 local; new slot is 08:26.
      const options = { defaultRoute, now, runtimeEnv: { [HOSTED_RUNTIME_PROCESS_ENV]: '1' }, seeds: [seed], vaultRoot }
      await applyMurphManagedAutomations({ ...options, now: previousDay })
      await patchAutomation({ lookup: seed.automationId, now: previousDay, schedule: { kind: 'dailyLocal', localTime: '08:00' }, vaultRoot })
      const runtime = assistantCronRuntimeState.createAssistantCronCanonicalRuntimeRecord({ jobId: seed.automationId, now: previousDay.toISOString() })
      if (state === 'consumed' || state === 'yesterday') {
        runtime.state.lastSucceededAt = state === 'consumed' ? '2026-11-17T13:01:00.000Z' : '2026-11-16T13:01:00.000Z'
      } else if (state === 'expired') {
        runtime.state.lastFailedAt = '2026-11-17T13:01:00.000Z'
      } else if (state === 'pending') {
        runtime.state.pendingOccurrenceAt = '2026-11-17T13:00:00.000Z'
        runtime.state.retryAfterAt = '2026-11-17T13:06:00.000Z'
        runtime.state.consecutiveFailures = 1
      }
      await assistantCronRuntimeState.writeAssistantCronCanonicalRuntimeStore(resolveAssistantStatePaths(vaultRoot), { version: 1, jobs: [runtime] })

      const result = await applyMurphManagedAutomations(options)
      const record = await showAutomation({ automationId: seed.automationId, vaultRoot })
      const job = (await listAssistantCronJobs(vaultRoot)).find((entry) => entry.jobId === seed.automationId)
      if (state === 'pending') {
        expect(result.updated).toBe(0)
        expect(record?.schedule).toEqual({ kind: 'dailyLocal', localTime: '08:00' })
        expect(job?.state.nextRunAt).toBe('2026-11-17T13:06:00.000Z')
        return
      }
      expect(result.updated).toBe(1)
      expect(record?.schedule).toEqual({ kind: 'dailyLocal', localTime: '08:26' })
      const consumedToday = state === 'consumed' || state === 'expired'
      // Core changes the anchor to now, unless scheduleNotBefore moves it past
      // today's new slot. Cron must use the saved anchor, not rerun the old day.
      expect(record?.scheduleAnchorAt).toBe(consumedToday ? '2026-11-17T13:26:00.000Z' : now.toISOString())
      expect(job?.state.nextRunAt).toBe(consumedToday ? '2026-11-18T13:26:00.000Z' : '2026-11-17T13:26:00.000Z')
      await expect(applyMurphManagedAutomations({ ...options, now: new Date('2026-11-17T13:06:00Z') }))
        .resolves.toMatchObject({ updated: 0, skipped: 1 })
      expect(await showAutomation({ automationId: seed.automationId, vaultRoot })).toEqual(record)
    },
  )

  it('migrates overnight memory consolidation from :00 to its spread minute without rerunning a consumed day', async () => {
    const vaultRoot = await createVaultRoot()
    const vault = await loadVault({ vaultRoot })
    await writeFile(join(vaultRoot, vault.layout.metadata), JSON.stringify({
      ...vault.metadata,
      vaultId: 'vault_01JNV40W8VFYQ2H7CMJY5A9R4K',
      timezone: 'America/New_York',
    }))
    const seed = MURPH_MANAGED_AUTOMATIONS.find(
      (entry) => entry.automationId === MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID,
    )!
    // 2026-12-04 is a Friday (day 5); 08:05 UTC is 03:05 America/New_York.
    const previousDay = new Date('2026-12-03T12:00:00.000Z')
    const now = new Date('2026-12-04T08:05:00.000Z')
    const options = {
      defaultRoute,
      now,
      runtimeEnv: { [HOSTED_RUNTIME_PROCESS_ENV]: '1' },
      seeds: [seed],
      vaultRoot,
    }
    await applyMurphManagedAutomations({ ...options, now: previousDay })
    const initial = await showAutomation({ automationId: seed.automationId, vaultRoot })
    expect(initial?.schedule.kind).toBe('cron')
    if (initial?.schedule.kind !== 'cron') throw new Error('Expected cron schedule')
    const spreadMinute = Number.parseInt(initial.schedule.expression.split(' ')[0]!, 10)
    expect(spreadMinute).toBeGreaterThanOrEqual(0)
    expect(spreadMinute).toBeLessThan(60)
    // Choose a migration time before today's spread minute if spreadMinute > 0.
    const migrationNow = spreadMinute > 1
      ? new Date(`2026-12-04T08:${String(spreadMinute - 1).padStart(2, '0')}:00.000Z`)
      : now

    await patchAutomation({
      lookup: seed.automationId,
      now: previousDay,
      schedule: { kind: 'cron', expression: '0 3 * * 1,3,5' },
      vaultRoot,
    })
    const runtime = assistantCronRuntimeState.createAssistantCronCanonicalRuntimeRecord({
      jobId: seed.automationId,
      now: previousDay.toISOString(),
    })
    runtime.state.lastSucceededAt = '2026-12-04T08:00:30.000Z'
    await assistantCronRuntimeState.writeAssistantCronCanonicalRuntimeStore(
      resolveAssistantStatePaths(vaultRoot),
      { version: 1, jobs: [runtime] },
    )

    const result = await applyMurphManagedAutomations({ ...options, now: migrationNow })
    expect(result.updated).toBe(1)
    const migrated = await showAutomation({ automationId: seed.automationId, vaultRoot })
    expect(migrated?.schedule).toEqual(initial.schedule)
    const job = (await listAssistantCronJobs(vaultRoot)).find((entry) => entry.jobId === seed.automationId)
    // Must advance to Monday Dec 7 rather than firing a second time on Friday Dec 4.
    expect(job?.state.nextRunAt).toBe(
      `2026-12-07T08:${String(spreadMinute).padStart(2, '0')}:00.000Z`,
    )
  })

  it('clears stale cron continuity bindings while keeping occurrence history on foreground route recovery', async () => {
    const vaultRoot = await createVaultRoot()
    const staleLinqRoute = {
      channel: 'linq',
      deliverySource: null,
      deliveryTarget: 'chat-stale-1',
      identityId: null,
      participantId: null,
      threadId: null,
      threadIsDirect: true,
    }
    const liveTelegramRoute = {
      channel: 'telegram',
      deliverySource: null,
      deliveryTarget: 'tg-live-42',
      identityId: null,
      participantId: null,
      threadId: 'hid_tg_live_42',
      threadIsDirect: true,
    }
    const seed = MURPH_MANAGED_AUTOMATIONS.find(
      (entry) => entry.automationId === MURPH_WEEKLY_HEALTH_DIGEST_AUTOMATION_ID,
    )!
    const createdAt = new Date('2026-11-16T12:00:00.000Z')
    await applyMurphManagedAutomations({
      defaultRoute: staleLinqRoute,
      now: createdAt,
      routeValidationProfile: 'hosted',
      runtimeEnv: { [HOSTED_RUNTIME_PROCESS_ENV]: '1' },
      seeds: [seed],
      vaultRoot,
    })
    const created = (await showAutomation({
      automationId: seed.automationId,
      vaultRoot,
    }))!
    const paused = await pauseAutomationForUnavailableRoute({
      expectedUpdatedAt: created.updatedAt,
      lookup: seed.automationId,
      now: new Date('2026-11-17T12:00:00.000Z'),
      vaultRoot,
    })
    expect(paused?.status).toBe('paused')

    const runtime = assistantCronRuntimeState.createAssistantCronCanonicalRuntimeRecord({
      alias: 'linq-stale-alias',
      jobId: seed.automationId,
      now: '2026-11-16T12:00:00.000Z',
      sessionId: 'asst_stale_linq_session',
    })
    runtime.state.lastSucceededAt = '2026-11-16T18:00:00.000Z'
    await assistantCronRuntimeState.writeAssistantCronCanonicalRuntimeStore(
      resolveAssistantStatePaths(vaultRoot),
      { version: 1, jobs: [runtime] },
    )

    await applyMurphManagedAutomations({
      defaultRoute: liveTelegramRoute,
      now: new Date('2026-11-18T12:00:00.000Z'),
      routeValidationProfile: 'hosted',
      runtimeEnv: { [HOSTED_RUNTIME_PROCESS_ENV]: '1' },
      seeds: [seed],
      vaultRoot,
    })

    const recoveredRecord = await showAutomation({
      automationId: seed.automationId,
      vaultRoot,
    })
    expect(recoveredRecord?.status).toBe('active')
    expect(recoveredRecord?.route).toEqual(liveTelegramRoute)

    const updatedRuntimeStore =
      await assistantCronRuntimeState.readAssistantCronCanonicalRuntimeStore(
        resolveAssistantStatePaths(vaultRoot),
      )
    const updatedRuntime =
      assistantCronRuntimeState.findAssistantCronCanonicalRuntimeRecord(
        updatedRuntimeStore,
        seed.automationId,
      )
    expect(updatedRuntime?.alias).toBeNull()
    expect(updatedRuntime?.sessionId).toBeNull()
    expect(updatedRuntime?.state.lastSucceededAt).toBe('2026-11-16T18:00:00.000Z')
  })
})
