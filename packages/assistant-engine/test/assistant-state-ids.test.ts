import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertAssistantCronJobId,
  assertAssistantCronRunId,
  assertAssistantOutboxIntentId,
  assertAssistantSessionId,
  assertAssistantTurnId,
  resolveAssistantOpaqueStateFilePath,
} from '../src/assistant/state-ids.ts'
import { isValidAssistantOpaqueId } from '@murphai/runtime-state/assistant-ids'

describe('assistant state ids', () => {
  it('normalizes valid opaque ids across the assistant runtime id helpers', () => {
    const validCases = [
      ['session', assertAssistantSessionId],
      ['turn', assertAssistantTurnId],
      ['intent', assertAssistantOutboxIntentId],
      ['cron_job', assertAssistantCronJobId],
      ['cron_run', assertAssistantCronRunId],
    ] as const

    for (const [value, assertId] of validCases) {
      expect(assertId(` ${value} `)).toBe(value)
    }

    expect(isValidAssistantOpaqueId('a'.repeat(192))).toBe(true)
    expect(isValidAssistantOpaqueId('a'.repeat(193))).toBe(false)
    expect(isValidAssistantOpaqueId('session/path')).toBe(false)
    expect(isValidAssistantOpaqueId('../session')).toBe(false)
    expect(isValidAssistantOpaqueId(null)).toBe(false)
  })

  it('keeps resolved runtime paths inside the requested directory', () => {
    const directory = path.join('/tmp', 'assistant-state-ids')

    expect(
      resolveAssistantOpaqueStateFilePath({
        directory,
        extension: '.json',
        kind: 'turn',
        value: ' turn_123 ',
      }),
    ).toBe(path.resolve(directory, 'turn_123.json'))

    expect(() =>
      resolveAssistantOpaqueStateFilePath({
        directory,
        extension: '/../../escaped.json',
        kind: 'turn',
        value: 'turn_123',
      }),
    ).toThrowError(/resolve inside the expected runtime storage directory/u)
  })

  it('reports null values in invalid opaque id errors', () => {
    expect(() => assertAssistantSessionId(null)).toThrowError(/opaque runtime ids/u)
    expect(() =>
      resolveAssistantOpaqueStateFilePath({
        directory: path.join('/tmp', 'assistant-state-ids'),
        extension: '.json',
        kind: 'cron run',
        value: null,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: 'ASSISTANT_INVALID_RUNTIME_ID',
        context: expect.objectContaining({
          kind: 'cron run',
          value: null,
        }),
      }),
    )
  })
})
