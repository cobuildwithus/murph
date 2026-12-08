import { toLocalDayKey } from '@murphai/contracts'
import { listAutomaticMealPhotoCloseoutEventEntities } from '@murphai/query'
import { MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID } from './managed-automations.js'

export async function canSkipManagedAutomaticMealCloseout(input: {
  automationId: string
  lockTimeoutMs?: number
  occurrenceAt: string
  signal?: AbortSignal | null
  timeZone: string | null
  vaultRoot: string
}): Promise<boolean> {
  if (input.automationId !== MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID) return false
  input.signal?.throwIfAborted()
  const occurrenceAt = new Date(input.occurrenceAt)
  if (Number.isNaN(occurrenceAt.getTime())) {
    throw new TypeError('Automatic meal closeout requires a valid occurrence timestamp.')
  }
  // Use the same query-owned closeout selector as CLI closeout work without
  // rebuilding the full query projection or loading vault-usecases dynamically.
  const work = await listAutomaticMealPhotoCloseoutEventEntities(input.vaultRoot, {
    limit: 1,
    ...(input.lockTimeoutMs !== undefined ? { lockTimeoutMs: input.lockTimeoutMs } : {}),
    occurrenceAt: occurrenceAt.toISOString(),
    to: input.timeZone
      ? toLocalDayKey(occurrenceAt, input.timeZone)
      : undefined,
  })
  input.signal?.throwIfAborted()
  return work.length === 0
}
