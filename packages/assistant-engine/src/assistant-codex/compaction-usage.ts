import {
  readCodexNonEmptyString,
  readCodexRecord,
  readCodexTokenUsageBreakdown,
  type CodexTokenUsageBreakdown,
} from './app-server-protocol.js'

export interface CodexCompactionResponseUsage extends CodexTokenUsageBreakdown {
  responseId: string
}

export interface CodexTurnResponseUsage extends CodexCompactionResponseUsage {
  model: string | null
  requestKind: 'compaction' | 'turn'
  serviceTier: string | null
}

export interface CodexTurnResponseUsageCollector {
  overflowed: boolean
  responses: Map<string, CodexTurnResponseUsage>
}

export const CODEX_TURN_RESPONSE_USAGE_MAX_ENTRIES = 1_024

export function createCodexTurnResponseUsageCollector(): CodexTurnResponseUsageCollector {
  return {
    overflowed: false,
    responses: new Map<string, CodexTurnResponseUsage>(),
  }
}

export function readCodexTurnResponseUsages(
  collector: CodexTurnResponseUsageCollector,
): readonly CodexTurnResponseUsage[] | undefined {
  if (collector.overflowed || collector.responses.size === 0) {
    return undefined
  }
  return [...collector.responses.values()]
}

export function collectCodexCompactionResponseUsage(
  message: unknown,
  identity: { threadId: string; turnId: string | null },
  responses: Map<string, CodexCompactionResponseUsage>,
): void {
  const usage = readCodexCompactionResponseUsage(message, identity)
  if (usage && responses.size < 32 && !responses.has(usage.responseId)) {
    responses.set(usage.responseId, usage)
  }
}

export function collectCodexTurnResponseUsage(
  message: unknown,
  identity: { threadId: string | null; turnId: string | null },
  collector: CodexTurnResponseUsageCollector,
  metadata: {
    maxEntries?: number
    model: string | null
    requestKind: 'compaction' | 'turn'
    serviceTier: string | null
  },
): void {
  if (identity.threadId === null) {
    return
  }
  const usage = readCodexCompactionResponseUsage(message, {
    threadId: identity.threadId,
    turnId: identity.turnId,
  })
  if (!usage || collector.responses.has(usage.responseId)) {
    return
  }
  const maxEntries = metadata.maxEntries ?? CODEX_TURN_RESPONSE_USAGE_MAX_ENTRIES
  if (collector.overflowed || collector.responses.size >= maxEntries) {
    collector.overflowed = true
    return
  }
  collector.responses.set(usage.responseId, {
    ...usage,
    model: metadata.model,
    requestKind: metadata.requestKind,
    serviceTier: metadata.serviceTier,
  })
}

// The raw notification carries numeric buckets only. Never retain response
// items/content or accept completions from another thread or compaction turn.
export function readCodexCompactionResponseUsage(
  message: unknown,
  identity: { threadId: string; turnId: string | null },
): CodexCompactionResponseUsage | null {
  const event = readCodexRecord(message)
  const params = readCodexRecord(event?.params)
  if (
    event?.method !== 'rawResponse/completed'
    || identity.turnId === null
    || params?.threadId !== identity.threadId
    || params?.turnId !== identity.turnId
  ) return null
  const responseId = readCodexNonEmptyString(params.responseId)
  const usage = readCodexTokenUsageBreakdown(params.usage)
  if (
    !responseId || responseId.length > 512 || !usage
    || usage.totalTokens !== usage.inputTokens + usage.outputTokens
    || usage.cachedInputTokens + usage.cacheWriteInputTokens > usage.inputTokens
    || usage.reasoningOutputTokens > usage.outputTokens
  ) return null
  return { ...usage, responseId }
}
