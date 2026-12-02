import { hasClinicalRunChanges, initializeVault } from '@murphai/core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { sendAssistantNotificationLocal } from '../src/assistant-service.js'
import { runAssistantCronJobNow } from '../src/assistant/cron.ts'
import { importClinicalReviewFixture } from "./support/clinical-review-fixture.ts"
import { markAssistantContextSnapshotDirty, listAssistantContextSnapshotDirtyDomainsForPath, readAssistantContextSnapshotPrompt, refreshAssistantContextSnapshot } from "../src/assistant/context-snapshot.ts"
import { clinicalReviewInstructions, queueClinicalChange } from '../src/assistant/cron/clinical-change.ts'
import { readAssistantCronStore } from '../src/assistant/cron/store.ts'
import { createAssistantOutboxIntent, listAssistantOutboxIntents, sendAssistantOutboxDispatchMessage } from '../src/assistant/outbox.ts'
import { pruneAssistantGeneratedDeliveryResidue } from '../src/assistant/runtime-residue.ts'
import { resolveAssistantStatePaths } from '../src/assistant/store/paths.ts'

vi.mock('../src/assistant-service.js', () => ({ sendAssistantNotificationLocal: vi.fn() }))

describe('daily hospital notification integration', () => {
  it.each([false, true])('filters the scheduled reviewer input and assistant availability for a mixed run %s', async mixed => {
    const vault = await mkdtemp(path.join(tmpdir(), 'clinical-review-proof-'))
    try {
      await initializeVault({ vaultRoot: vault, timezone: 'UTC' })
      const { runRef, runId, snapshot, withdraw } = await importClinicalReviewFixture(vault, mixed)
      expect(await hasClinicalRunChanges(vault, runId)).toBe(mixed)
      const instructions = await clinicalReviewInstructions(vault, runRef)
      expect(instructions === null).toBe(!mixed)
      expect(snapshot.receipt.changes.length).toBe(mixed ? 2 : 1)
      for (const change of snapshot.receipt.changes) {
        const included = snapshot.receipt.presentation?.visibleChanges.some(visible => visible.eventId === change.eventId)
        expect(Boolean(instructions?.includes(change.eventId))).toBe(included)
      }
      const threadId = 'synthetic-review-thread'
      await queueClinicalChange({ vault, runId, occurredAt: new Date().toISOString(), decision: { mode: 'detail', threadId } })
      const [job] = (await readAssistantCronStore(resolveAssistantStatePaths(vault))).jobs
      const provider = vi.mocked(sendAssistantNotificationLocal)
      provider.mockClear()
      if (mixed) provider.mockRejectedValueOnce(new Error('Synthetic provider boundary'))
      try {
        await runAssistantCronJobNow({ vault, job: job!.jobId, trigger: 'scheduled', executionContext: {
          hosted: { memberId: 'synthetic-review-member', userEnvKeys: [], resolveScheduledLinqRoute:
            async () => ({ target: threadId, threadIsDirect: true, clinicalReplyAuthorized: true }) },
        } })
        expect(provider.mock.calls.length).toBe(mixed ? 1 : 0)
        if (mixed) expect(provider.mock.calls[0]![0].instructions?.includes(instructions!)).toBe(true)
      } finally { provider.mockClear() }
      const refresh = async () => {
        const domains = listAssistantContextSnapshotDirtyDomainsForPath("ledger/clinical-change-receipts/synthetic.jsonl")
        await markAssistantContextSnapshotDirty({ vaultRoot: vault, domains })
        await refreshAssistantContextSnapshot({ vaultRoot: vault })
      }
      await refresh()
      const prompt = await readAssistantContextSnapshotPrompt({ vaultRoot: vault })
      const present = /test records outside the blood-test panels are present|blood test records are present/i
      expect(present.test(prompt ?? '')).toBe(true)
      await withdraw()
      await refresh()
      expect(present.test(await readAssistantContextSnapshotPrompt({ vaultRoot: vault }) ?? '')).toBe(false)
      expect(await clinicalReviewInstructions(vault, runRef)).toBeNull()
    } finally { await rm(vault, { recursive: true, force: true }) }
  })

  it('selects the checkpointed reply on restore and discards a longer second generation', async () => {
    const vault = await mkdtemp(path.join(tmpdir(), 'clinical-saved-'))
    try {
      await initializeVault({ vaultRoot: vault })
      const runId = 'crr_' + 'q'.repeat(32)
      const savedTurnId = 'turn_' + '1'.repeat(32)
      const occurredAt = new Date().toISOString()
      const decision = { mode: 'detail' as const, threadId: 'synthetic-private', savedTurnId }
      const replay = () => queueClinicalChange({ vault, runId, occurredAt, decision })
      expect(await replay()).toMatchObject({ savedReplyResult: { turnId: savedTurnId, status: 'missing' } })
      const stage = (turnId: string, suffix: string) => {
        const key = 'clinical-change:v1:' + runId + ':detail:' + turnId + suffix
        return createAssistantOutboxIntent({ vault, channel: 'linq', threadId: decision.threadId, threadIsDirect: true,
          turnId, sessionId: 'synthetic-session', dedupeToken: key, deliveryIdempotencyKey: key, message: 'Synthetic reply.' })
      }
      const first = await stage(savedTurnId, ':bubble:0')
      expect((await pruneAssistantGeneratedDeliveryResidue({ vault })).clinicalReplies).toBeUndefined()
      const final = await stage(savedTurnId, '')
      expect((await pruneAssistantGeneratedDeliveryResidue({ vault })).clinicalReplies).toEqual([{ runId, turnId: savedTurnId }])
      for (const suffix of [':bubble:0', ':bubble:1', '']) await stage('turn_' + '2'.repeat(32), suffix)
      expect(await replay()).toMatchObject({ deliveryIntentIds: [first.intentId, final.intentId] })
      expect((await readAssistantCronStore(resolveAssistantStatePaths(vault))).jobs).toEqual([])
    } finally { await rm(vault, { recursive: true, force: true }) }
  })

  it.each(['detail', 'off'] as const)('daily clinical notification journey %s', async mode => {
    const vault = await mkdtemp(path.join(tmpdir(), 'clinical-review-journey-'))
    try {
      await initializeVault({ vaultRoot: vault, timezone: 'UTC' })
      const threadId = 'synthetic-private-thread'
      const decision = mode === 'off' ? { mode } : { mode, threadId }
      const input = { decision, runId: 'synthetic-origin', occurredAt: new Date().toISOString(), vault }
      await queueClinicalChange(input)
      await queueClinicalChange(input)
      const intents = await listAssistantOutboxIntents(vault)
      const { jobs } = await readAssistantCronStore(resolveAssistantStatePaths(vault))
      expect(intents).toHaveLength(0)
      expect(jobs).toHaveLength(mode === 'detail' ? 1 : 0)
      if (mode === 'detail') {
        const job = jobs[0]!
        expect(job).toMatchObject({ keepAfterRun: false, schedule: { kind: 'at' }, clinicalChange: { runId: input.runId } })
        const resolveScheduledLinqRoute = vi.fn(async () => ({ target: threadId, threadIsDirect: true }))
        const result = await runAssistantCronJobNow({ vault, job: job.jobId, trigger: 'scheduled',
          executionContext: { hosted: { memberId: 'synthetic-member', userEnvKeys: [], resolveScheduledLinqRoute } },
        })
        expect(resolveScheduledLinqRoute).toHaveBeenCalledWith(expect.objectContaining({
          homeRouteFallbackAllowed: false, idempotencyKey: 'clinical-change:v1:synthetic-origin:detail', target: threadId, targetKind: 'thread',
        }))
        expect(result.run).toMatchObject({ outcome: 'skipped_gate', reason: 'linq_health_preflight' })
        expect(sendAssistantNotificationLocal).not.toHaveBeenCalled()
        expect(result.runErrorCode).toBe('ASSISTANT_LINQ_EGRESS_CLINICAL_IMESSAGE_ONLY_UNAVAILABLE')
        await expect(sendAssistantOutboxDispatchMessage({
          vault, channel: 'email', threadId: 'alternate-synthetic-thread', message: 'Synthetic message',
          sessionId: 'synthetic-session', turnId: 'synthetic-turn', deliveryIdempotencyKey: 'clinical-change:v1:synthetic-origin:detail:bubble:2',
        })).rejects.toMatchObject({ code: 'clinical_imessage_only_unavailable' })
        expect(await listAssistantOutboxIntents(vault)).toHaveLength(0)
      }
    } finally { await rm(vault, { recursive: true, force: true }) }
  })
})
