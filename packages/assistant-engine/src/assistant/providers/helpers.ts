import { CLI_TIMING_EVENT_METHOD, normalizeCliTiming } from '@murphai/runtime-state/cli-timing'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { getAssistantBindingContextLines } from '../bindings.js'
import type {
  CodexTurnResponseUsage,
} from '../../assistant-codex/compaction-usage.js'
import {
  readCodexNonEmptyString,
  readCodexRecord,
  readCodexServerNotification,
  readCodexThreadTokenUsage,
  type CodexThreadTokenUsage,
  type CodexTokenUsageBreakdown,
} from '../../assistant-codex/app-server-protocol.js'
import {
  normalizeNullableString,
} from '../shared.js'
import {
  type AssistantProviderConfig,
} from '@murphai/operator-config/assistant/provider-config'
import {
  resolveAssistantCodexUsageProviderName,
} from '@murphai/operator-config/assistant/target-runtime'
import {
  vaultCliBatchResultSchema,
} from '@murphai/operator-config/vault-cli-contracts'
import {
  resolveCodexCommandFamily,
  resolveCodexVaultCliCommandArgv,
} from '../../assistant-codex/command-family.js'
import {
  isCodexActionStructurallyFailed,
} from '../../assistant-codex/action-outcome.js'
import {
  buildAssistantTurnProfileToolIdentityLabel,
  ASSISTANT_TURN_PROFILE_MAX_REQUESTS,
  ASSISTANT_TURN_PROFILE_MAX_TOOLS,
  ASSISTANT_TURN_PROFILE_SCHEMA,
  ASSISTANT_TURN_PROFILE_KNOWLEDGE_COUNT_KEYS,
  type AssistantTurnProfileKnowledgeCounts,
  type AssistantUsageTokenPricingBasis,
} from '@murphai/hosted-execution/assistant-usage'
import {
  resolveHostedAiUsageTokenPricingBasis,
} from '@murphai/hosted-execution/runtime-control'
import type {
  AssistantUserMessageContentPart,
} from '../content-types.js'
import type {
  AssistantProviderRequestOutcome,
  AssistantProviderServiceTier,
  AssistantProviderTurnExecutionInput,
  AssistantProviderUsage,
  AssistantProviderUsageDraft,
} from './types.js'

const CODEX_USAGE_EXTRACTION_VERSION = 'codex-usage-v1'

function requireAssistantProviderUserPrompt(
  input: AssistantProviderTurnExecutionInput,
): string {
  const userPrompt = normalizeNullableString(input.userPrompt)
  if (userPrompt) {
    return userPrompt
  }

  throw new Error(
    'Assistant provider turns require either prompt or userPrompt.',
  )
}

function resolveAssistantProviderContextSections(
  input: AssistantProviderTurnExecutionInput,
): string[] {
  const contextLines =
    input.sessionContext?.binding
      ? getAssistantBindingContextLines(input.sessionContext.binding)
      : []
  const turnContextPrompt = normalizeNullableString(input.turnContextPrompt)

  return [
    turnContextPrompt,
    contextLines.length > 0
      ? `Conversation context:\n${contextLines.join('\n')}`
      : null,
  ].filter((section): section is string => Boolean(section))
}

function resolveAssistantProviderComposedUserContent(
  input: AssistantProviderTurnExecutionInput,
  options: {
    labelUserPrompt: boolean
  },
): string {
  const userPrompt = requireAssistantProviderUserPrompt(input)
  return [
    ...resolveAssistantProviderContextSections(input),
    options.labelUserPrompt ? `User message:\n${userPrompt}` : userPrompt,
  ]
    .join('\n\n')
}

function sanitizeAssistantModelContentParts(
  content: readonly AssistantUserMessageContentPart[],
): AssistantUserMessageContentPart[] {
  return content.flatMap((part) => {
    if (
      part
      && typeof part === 'object'
      && 'type' in part
      && part.type === 'text'
      && typeof part.text === 'string'
    ) {
      const text = part.text.trim()
      return text.length > 0 ? [{ ...part, text }] : []
    }

    return [part]
  })
}

export function resolveAssistantProviderFlatPromptConversationHistorySection(
  input: AssistantProviderTurnExecutionInput,
): string | null {
  const conversationHistoryLines = serializeAssistantConversationMessages(
    input.conversationHistoryMessages ?? [],
  )

  return conversationHistoryLines.length > 0
    ? `Recent conversation history for context only; do not answer these prior messages:\n${conversationHistoryLines.join('\n\n')}`
    : null
}

function serializeAssistantConversationMessages(
  messages: ReadonlyArray<{
    content: string | AssistantUserMessageContentPart[]
    occurredAt?: string
    role: 'assistant' | 'user'
  }>,
): string[] {
  return messages.flatMap((message) => {
    const content = Array.isArray(message.content)
      ? serializeAssistantConversationContent(message.content)
      : message.content.trim()
    if (content.length === 0) {
      return []
    }

    const label = message.role === 'assistant' ? 'Assistant' : 'User'
    const occurredAt = normalizeNullableString(message.occurredAt)
    return [`${label}${occurredAt ? ` at ${occurredAt}` : ''}:\n${content}`]
  })
}

function serializeAssistantConversationContent(
  content: readonly AssistantUserMessageContentPart[],
): string {
  return sanitizeAssistantModelContentParts(content)
    .map((part) => {
      if (part.type === 'text') {
        return part.text
      }

      if (part.type === 'file') {
        return `Assistant shared file${part.filename ? ` (${part.filename})` : ''}.`
      }

      return `Assistant shared image${part.mediaType ? ` (${part.mediaType})` : ''}.`
    })
    .join('\n\n')
    .trim()
}

export function resolveAssistantProviderPrompt(
  input: AssistantProviderTurnExecutionInput,
): string {
  const explicitPrompt = normalizeNullableString(input.prompt)
  if (explicitPrompt) {
    const turnContextPrompt = normalizeNullableString(input.turnContextPrompt)
    return [
      turnContextPrompt,
      explicitPrompt,
    ]
      .filter((section): section is string => section !== null)
      .join('\n\n')
  }

  return [
    resolveAssistantProviderFlatPromptConversationHistorySection(input),
    resolveAssistantProviderComposedUserContent(input, {
      labelUserPrompt: true,
    }),
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n\n')
}

export function extractCodexAssistantProviderUsage(input: {
  providerConfig: AssistantProviderConfig
  rawEvents: readonly unknown[]
  responseUsages?: readonly CodexTurnResponseUsage[]
  serviceTier?: AssistantProviderServiceTier | null
}): AssistantProviderUsage {
  const completion = findAssistantCodexCompletionEvent(input.rawEvents)
  const completionTurn = completion
    ? readCodexRecord(completion.params.turn)
    : null
  const turnId = readCodexNonEmptyString(completionTurn?.id)
  const dedupedResponseUsages = dedupeCodexTurnResponseUsages(input.responseUsages)
  const usageSource = resolveAssistantCodexUsageSource({
    rawEvents: input.rawEvents,
    responseUsages: dedupedResponseUsages,
    turnId,
  })
  const usage = usageSource?.record ?? null
  const sanitizedRawUsageJson = usage ? sanitizeCodexUsage(usage) : null
  const turnProfileJson = buildAssistantCodexTurnProfileJson({
    rawEvents: input.rawEvents,
    responseUsages: dedupedResponseUsages,
    turnId,
  })
  const providerName = resolveAssistantCodexUsageProviderName(
    input.providerConfig.target.modelProvider,
  )
  const requestedModel = input.providerConfig.target.model
  const servedModel = findAssistantCodexCurrentTurnReroutedModel({
    rawEvents: input.rawEvents,
    turnId,
  }) ?? requestedModel

  return {
    apiKeyEnv: null,
    baseUrl: null,
    cacheWriteTokens: usage?.cacheWriteInputTokens ?? null,
    cachedInputTokens: usage?.cachedInputTokens ?? null,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    providerMetadataJson: completion ?? null,
    providerName,
    providerRequestId: turnId,
    rawUsageJson: sanitizedRawUsageJson,
    rawUsageJsonHash: sanitizedRawUsageJson
      ? hashAssistantProviderStableJson(sanitizedRawUsageJson)
      : null,
    reasoningTokens: usage?.reasoningOutputTokens ?? null,
    requestedModel,
    servedModel,
    tokenPricingBasis: resolveCodexAssistantProviderTokenPricingBasis({
      model: servedModel,
      modelProvider: providerName,
      serviceTier: input.serviceTier ?? null,
    }),
    totalTokens: usage?.totalTokens ?? null,
    turnProfileJson,
    usageExtractionSourcePath: usageSource?.sourcePath ?? null,
    usageExtractionVersion: CODEX_USAGE_EXTRACTION_VERSION,
  }
}

function findAssistantCodexCurrentTurnReroutedModel(input: {
  rawEvents: readonly unknown[]
  turnId: string | null
}): string | null {
  let currentTurnId = input.turnId
  let currentTurnStarted = false
  let servedModel: string | null = null

  for (const rawEvent of input.rawEvents) {
    const notification = readCodexServerNotification(rawEvent)
    if (!notification) {
      continue
    }

    if (notification.method === 'turn/started') {
      const startedTurnId = readCodexNonEmptyString(
        readCodexRecord(notification.params.turn)?.id,
      )
      if (startedTurnId) {
        currentTurnId ??= startedTurnId
        currentTurnStarted = startedTurnId === currentTurnId
      }
      continue
    }

    if (!currentTurnStarted) {
      continue
    }

    if (notification.method === 'model/rerouted') {
      servedModel = readCodexNonEmptyString(notification.params.toModel)
        ?? servedModel
      continue
    }

    if (notification.method === 'turn/completed') {
      const completedTurnId = readCodexNonEmptyString(
        readCodexRecord(notification.params.turn)?.id,
      )
      if (completedTurnId === currentTurnId) {
        break
      }
    }
  }

  return servedModel
}

interface AssistantCodexTokenUsageEvent {
  index: number
  last: CodexTokenUsageBreakdown
  threadId: string
  tokenUsage: CodexThreadTokenUsage
  total: CodexTokenUsageBreakdown
  turnId: string
}

function dedupeCodexTurnResponseUsages(
  responseUsages: readonly CodexTurnResponseUsage[] | undefined,
): readonly CodexTurnResponseUsage[] | undefined {
  if (!responseUsages || responseUsages.length <= 1) {
    return responseUsages
  }
  const seenIds = new Set<string>()
  const deduped: CodexTurnResponseUsage[] = []
  for (const response of responseUsages) {
    if (seenIds.has(response.responseId)) {
      continue
    }
    seenIds.add(response.responseId)
    deduped.push(response)
  }
  return deduped
}

function resolveAssistantCodexUsageSource(input: {
  rawEvents: readonly unknown[]
  responseUsages: readonly CodexTurnResponseUsage[] | undefined
  turnId: string | null
}): { record: CodexTokenUsageBreakdown; sourcePath: string } | null {
  return resolveAssistantCodexResponseUsageSource(input.responseUsages)
    ?? findAssistantCodexThreadTokenUsageSource({
      rawEvents: input.rawEvents,
      turnId: input.turnId,
    })
}

function resolveAssistantCodexResponseUsageSource(
  responseUsages: readonly CodexTurnResponseUsage[] | undefined,
): { record: CodexTokenUsageBreakdown; sourcePath: string } | null {
  if (!responseUsages || responseUsages.length === 0) {
    return null
  }

  let cacheWriteInputTokens = 0
  let cacheWrite12hInputTokens = 0
  let cachedInputTokens = 0
  let inputTokens = 0
  let outputTokens = 0
  let reasoningOutputTokens = 0
  let totalTokens = 0

  for (const response of responseUsages) {
    cacheWriteInputTokens += response.cacheWriteInputTokens
    cacheWrite12hInputTokens += response.cacheWrite12hInputTokens ?? 0
    cachedInputTokens += response.cachedInputTokens
    inputTokens += response.inputTokens
    outputTokens += response.outputTokens
    reasoningOutputTokens += response.reasoningOutputTokens
    totalTokens += response.totalTokens
  }

  return {
    record: {
      cacheWriteInputTokens,
      ...(cacheWrite12hInputTokens > 0 ? { cacheWrite12hInputTokens } : {}),
      cachedInputTokens,
      inputTokens,
      outputTokens,
      reasoningOutputTokens,
      totalTokens,
    },
    // Multi-response sums end with `tokenUsage.total.delta` so both old and new
    // Web allowance readers treat them as cumulative (never >272K single-call).
    sourcePath: responseUsages.length === 1
      ? 'rawResponse.completed.usage'
      : 'rawResponse.completed.tokenUsage.total.delta',
  }
}

function findAssistantCodexThreadTokenUsageSource(input: {
  rawEvents: readonly unknown[]
  turnId: string | null
}): { record: CodexTokenUsageBreakdown; sourcePath: string } | null {
  const tokenUsageEvents = readAssistantCodexThreadTokenUsageEvents(input)
  const totalDeltaUsage = resolveAssistantCodexThreadTokenUsageTotalDelta(
    tokenUsageEvents,
  )
  if (totalDeltaUsage) {
    return {
      record: totalDeltaUsage,
      sourcePath: 'thread.tokenUsage.total.delta',
    }
  }

  const last = tokenUsageEvents.at(-1)?.last ?? null
  return last
    ? {
        record: last,
        sourcePath: 'thread.tokenUsage.last',
      }
    : null
}

function readAssistantCodexThreadTokenUsageEvents(input: {
  rawEvents: readonly unknown[]
  turnId: string | null
}): AssistantCodexTokenUsageEvent[] {
  const turnStartedEventIndex = findAssistantCodexTurnStartedEventIndex(input)
  const currentTurnOutputEventIndex =
    findAssistantCodexCurrentTurnOutputEventIndex({
      ...input,
      turnStartedEventIndex,
    })

  const preStartTotals = new Set<string>()
  const events: AssistantCodexTokenUsageEvent[] = []
  for (let index = 0; index < input.rawEvents.length; index += 1) {
    const pair = readAssistantCodexTokenUsagePairFromEvent(input.rawEvents[index])
    if (!pair) {
      continue
    }
    if (turnStartedEventIndex !== null && index < turnStartedEventIndex) {
      preStartTotals.add(serializeCodexTokenUsageKey(pair.total))
      continue
    }
    if (input.turnId !== null && pair.turnId !== input.turnId) {
      continue
    }
    events.push({ index, ...pair })
  }

  if (currentTurnOutputEventIndex === null) {
    // Drop pure pre-start replays when the turn produced no output at all.
    return events.filter(
      (event) => !preStartTotals.has(serializeCodexTokenUsageKey(event.total)),
    )
  }

  const postOutputEvents = events.filter(
    (event) => event.index >= currentTurnOutputEventIndex,
  )
  return postOutputEvents.length > 0
    ? postOutputEvents
    : events.filter(
        (event) => !preStartTotals.has(serializeCodexTokenUsageKey(event.total)),
      )
}

function serializeCodexTokenUsageKey(usage: CodexTokenUsageBreakdown): string {
  return [
    usage.inputTokens,
    usage.cachedInputTokens,
    usage.cacheWriteInputTokens,
    usage.cacheWrite12hInputTokens ?? 0,
    usage.outputTokens,
    usage.reasoningOutputTokens,
    usage.totalTokens,
  ].join(':')
}

function sanitizeCodexUsage(
  usage: CodexTokenUsageBreakdown,
): Record<string, unknown> {
  return {
    cacheWriteInputTokens: usage.cacheWriteInputTokens,
    ...(usage.cacheWrite12hInputTokens ? { cacheWrite12hInputTokens: usage.cacheWrite12hInputTokens } : {}),
    cachedInputTokens: usage.cachedInputTokens,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    reasoningOutputTokens: usage.reasoningOutputTokens,
    totalTokens: usage.totalTokens,
  }
}

type AssistantTurnProfileToolKind = 'command' | 'dynamic_tool' | 'mcp_tool'

interface AssistantTurnProfileToolAggregate {
  calls: number
  durationKnownCalls: number
  durationMs: number
  failedCalls: number
  kind: AssistantTurnProfileToolKind
  label: string
  outputBytesMax: number
  outputBytesTotal: number
  knowledgeCounts?: AssistantTurnProfileKnowledgeCounts
}

interface AssistantTurnProfileToolAggregateRead {
  aggregates: AssistantTurnProfileToolAggregate[]
  attributionTruncated: boolean
}

// The receiver appends this event; never inspect tool result text for diagnostics.
// Keep optional validation outside the legacy aggregate/accounting reducer.
function readAssistantCliTiming(input: { rawEvents: readonly unknown[]; turnId: string | null }) {
  for (let index = input.rawEvents.length - 1; index >= 0; index -= 1) {
    const record = readCodexRecord(input.rawEvents[index])
    const params = readCodexRecord(record?.params)
    if (record?.method === CLI_TIMING_EVENT_METHOD && params?.turnId === input.turnId) {
      const cliTiming = normalizeCliTiming(params?.timing)
      return cliTiming ? { cliTiming } : {}
    }
  }
  return {}
}

// Compact per-turn profile derived entirely from notifications Codex already
// emits (thread/tokenUsage/updated per provider request, item/completed per
// tool call). This is what lets prod answer "which tool calls and which
// requests made this turn expensive" without re-deriving anything client-side.
// The request series reuses the same filtered event reader as the billed
// totals so the profile always reconciles with the row's token deltas.
export function buildAssistantCodexTurnProfileJson(input: {
  rawEvents: readonly unknown[]
  responseUsages?: readonly CodexTurnResponseUsage[]
  turnId: string | null
}): Record<string, unknown> | null {
  const tokenUsageEvents = readAssistantCodexThreadTokenUsageEvents(input)
  const requests = input.responseUsages && input.responseUsages.length > 0
    ? input.responseUsages.map((response) => ({
        cachedInput: response.cachedInputTokens,
        input: response.inputTokens,
        output: response.outputTokens,
        ...(response.cacheWriteInputTokens > 0
          ? { cacheWrite: response.cacheWriteInputTokens }
          : {}),
        ...(response.cacheWrite12hInputTokens
          ? { cacheWrite12h: response.cacheWrite12hInputTokens }
          : {}),
        ...(response.model ? { model: response.model } : {}),
        ...(response.serviceTier ? { serviceTier: response.serviceTier } : {}),
        requestKind: response.requestKind,
      }))
    : tokenUsageEvents.map((event) => ({
        cachedInput: event.last.cachedInputTokens,
        input: event.last.inputTokens,
        output: event.last.outputTokens,
        ...(event.last.cacheWriteInputTokens > 0
          ? { cacheWrite: event.last.cacheWriteInputTokens }
          : {}),
        ...(event.last.cacheWrite12hInputTokens
          ? { cacheWrite12h: event.last.cacheWrite12hInputTokens }
          : {}),
      }))
  const modelContextWindow = tokenUsageEvents.at(-1)?.tokenUsage.modelContextWindow
    ?? null

  const toolsByKindAndLabel = new Map<string, AssistantTurnProfileToolAggregate>()
  let toolAttributionTruncated = false
  const startIndex = findAssistantCodexTurnStartedEventIndex(input) ?? 0
  for (let index = startIndex; index < input.rawEvents.length; index += 1) {
    const notification = readCodexServerNotification(input.rawEvents[index])
    if (notification?.method !== 'item/completed') {
      continue
    }
    if (
      input.turnId !== null &&
      readCodexNonEmptyString(notification.params.turnId) !== input.turnId
    ) {
      continue
    }

    const item = readCodexRecord(notification.params.item)
    const toolRead = readAssistantTurnProfileToolAggregates(item)
    if (!toolRead) {
      continue
    }
    toolAttributionTruncated ||= toolRead.attributionTruncated

    for (const aggregate of toolRead.aggregates) {
      const aggregateKey = JSON.stringify([aggregate.kind, aggregate.label])
      const existing = toolsByKindAndLabel.get(aggregateKey)
      if (existing) {
        if (!mergeAssistantTurnProfileToolAggregate(existing, aggregate)) {
          return null
        }
      } else {
        toolsByKindAndLabel.set(aggregateKey, aggregate)
      }
    }
  }

  if (requests.length === 0 && toolsByKindAndLabel.size === 0) {
    return null
  }

  const tools = [...toolsByKindAndLabel.values()].sort((left, right) => {
    if (right.durationMs !== left.durationMs) {
      return right.durationMs > left.durationMs ? 1 : -1
    }
    if (right.outputBytesTotal !== left.outputBytesTotal) {
      return right.outputBytesTotal > left.outputBytesTotal ? 1 : -1
    }
    return 0
  })

  return {
    ...readAssistantCliTiming(input),
    modelContextWindow,
    requestCount: requests.length,
    requests: requests.slice(-ASSISTANT_TURN_PROFILE_MAX_REQUESTS),
    requestsTruncated: requests.length > ASSISTANT_TURN_PROFILE_MAX_REQUESTS,
    schema: ASSISTANT_TURN_PROFILE_SCHEMA,
    tools: tools.slice(0, ASSISTANT_TURN_PROFILE_MAX_TOOLS).map((tool) => ({
      calls: tool.calls,
      durationKnownCalls: tool.durationKnownCalls,
      durationMs: tool.durationMs,
      failedCalls: tool.failedCalls,
      kind: tool.kind,
      label: tool.label,
      outputBytesMax: tool.outputBytesMax,
      outputBytesTotal: tool.outputBytesTotal,
      ...(tool.knowledgeCounts ? { knowledgeCounts: tool.knowledgeCounts } : {}),
    })),
    toolsTruncated:
      toolAttributionTruncated
      || tools.length > ASSISTANT_TURN_PROFILE_MAX_TOOLS,
  }
}

function readAssistantTurnProfileToolAggregates(
  item: Record<string, unknown> | null,
): AssistantTurnProfileToolAggregateRead | null {
  const itemType = readAssistantProviderString(item?.type)
  if (!item || !itemType) {
    return null
  }

  if (itemType === 'commandExecution') {
    const aggregatedOutput = item.aggregatedOutput
    const label = resolveCodexCommandFamily({
      allowKnownShellWrapper: true,
      commandLabel: readAssistantProviderString(item.command),
      source: 'display',
    })
    if (label === 'vault-cli batch') {
      const batchRead = readAssistantTurnProfileBatchToolAggregates(aggregatedOutput)
      if (batchRead !== null) {
        return {
          aggregates: batchRead,
          attributionTruncated: false,
        }
      }
    }

    const durationMs = readAssistantProviderInteger(item, 'durationMs')
    const outputBytes = readAssistantTurnProfileUtf8Bytes(aggregatedOutput)
    const failed = isCodexActionStructurallyFailed({ item })

    return {
      aggregates: [{
        calls: 1,
        durationKnownCalls: durationMs === null ? 0 : 1,
        durationMs: durationMs ?? 0,
        failedCalls: failed ? 1 : 0,
        kind: 'command',
        label,
        outputBytesMax: outputBytes,
        outputBytesTotal: outputBytes,
        ...(label === 'vault-cli knowledge' ? {
          knowledgeCounts: readAssistantKnowledgeCounts(
            resolveCodexVaultCliCommandArgv({
              allowKnownShellWrapper: true,
              commandLabel: readAssistantProviderString(item.command),
            })?.[2],
            failed,
            failed ? readAssistantKnowledgeErrorCode(aggregatedOutput) : undefined,
          ),
        } : {}),
      }],
      attributionTruncated: label === 'vault-cli batch',
    }
  }

  if (itemType === 'mcpToolCall' || itemType === 'dynamicToolCall') {
    const tool = readAssistantProviderString(item.tool)
    const kind = itemType === 'mcpToolCall' ? 'mcp_tool' : 'dynamic_tool'
    const label = buildAssistantTurnProfileToolIdentityLabel({
      kind,
      tool,
    })

    const durationMs = readAssistantProviderInteger(item, 'durationMs')
    const outputBytes = readAssistantTurnProfileUtf8Bytes(
      itemType === 'mcpToolCall' ? item.result : item.contentItems,
    )
    return {
      aggregates: [{
        calls: 1,
        durationKnownCalls: durationMs === null ? 0 : 1,
        durationMs: durationMs ?? 0,
        failedCalls: isCodexActionStructurallyFailed({ item }) ? 1 : 0,
        kind,
        label,
        outputBytesMax: outputBytes,
        outputBytesTotal: outputBytes,
      }],
      attributionTruncated: false,
    }
  }

  return null
}

function readAssistantTurnProfileBatchToolAggregates(
  value: unknown,
): AssistantTurnProfileToolAggregate[] | null {
  if (typeof value !== 'string' || value.length === 0) {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }

  const parsedResult = vaultCliBatchResultSchema.safeParse(parsed)
  if (!parsedResult.success) {
    return null
  }
  const { commands } = parsedResult.data

  const aggregates: AssistantTurnProfileToolAggregate[] = []
  for (const command of commands) {
    const { argv, durationMs, ok, outputBytes, stdout = '' } = command
    // The v1 batch envelope counts UTF-16 code units, not bytes. Validate it
    // only as part of the envelope; byte metrics come from source-owned bytes.
    if (
      stdout.length > 0 && Buffer.byteLength(stdout, 'utf8') !== outputBytes
    ) {
      return null
    }

    const label = resolveCodexCommandFamily({ argv, source: 'batch_argv' })
    aggregates.push({
      calls: 1,
      durationKnownCalls: 1,
      durationMs,
      failedCalls: ok ? 0 : 1,
      kind: 'command',
      label,
      outputBytesMax: outputBytes,
      outputBytesTotal: outputBytes,
      ...(label === 'vault-cli knowledge' ? {
        knowledgeCounts: readAssistantKnowledgeCounts(argv[1], !ok, command.error?.code),
      } : {}),
    })
  }

  return aggregates
}

function mergeAssistantTurnProfileToolAggregate(
  target: AssistantTurnProfileToolAggregate,
  source: AssistantTurnProfileToolAggregate,
): boolean {
  const calls = safeAssistantTurnProfileIntegerSum(target.calls, source.calls)
  const durationKnownCalls = safeAssistantTurnProfileIntegerSum(
    target.durationKnownCalls,
    source.durationKnownCalls,
  )
  const durationMs = safeAssistantTurnProfileIntegerSum(
    target.durationMs,
    source.durationMs,
  )
  const failedCalls = safeAssistantTurnProfileIntegerSum(
    target.failedCalls,
    source.failedCalls,
  )
  const outputBytesTotal = safeAssistantTurnProfileIntegerSum(
    target.outputBytesTotal,
    source.outputBytesTotal,
  )
  if (
    calls === null
    || durationKnownCalls === null
    || durationMs === null
    || failedCalls === null
    || outputBytesTotal === null
  ) {
    return false
  }

  target.calls = calls
  target.durationKnownCalls = durationKnownCalls
  target.durationMs = durationMs
  target.failedCalls = failedCalls
  target.outputBytesMax = Math.max(target.outputBytesMax, source.outputBytesMax)
  target.outputBytesTotal = outputBytesTotal
  if (target.knowledgeCounts && source.knowledgeCounts) {
    for (const key of ASSISTANT_TURN_PROFILE_KNOWLEDGE_COUNT_KEYS) {
      target.knowledgeCounts[key] += source.knowledgeCounts[key]
    }
  }
  return true
}

function readAssistantKnowledgeCounts(
  operation: string | undefined,
  failed: boolean,
  code: unknown,
): AssistantTurnProfileKnowledgeCounts {
  const counts: AssistantTurnProfileKnowledgeCounts = {
    showCalls: 0, listCalls: 0, searchCalls: 0, writeCalls: 0, otherCalls: 0,
    notFoundFailures: 0, invalidFailures: 0, conflictFailures: 0, otherFailures: 0,
  }
  switch (operation) {
    case 'show': counts.showCalls = 1; break
    case 'list': counts.listCalls = 1; break
    case 'search': counts.searchCalls = 1; break
    case 'upsert':
    case 'append-section': counts.writeCalls = 1; break
    default: counts.otherCalls = 1
  }
  if (!failed) {
    return counts
  }
  switch (code) {
    case 'knowledge_page_not_found': counts.notFoundFailures = 1; break
    case 'knowledge_page_invalid': counts.invalidFailures = 1; break
    case 'knowledge_page_conflict':
    case 'knowledge_duplicate_slug': counts.conflictFailures = 1; break
    default: counts.otherFailures = 1
  }
  return counts
}

function readAssistantKnowledgeErrorCode(output: unknown): unknown {
  // Inspect only a bounded complete JSON error envelope. Unknown errors stay
  // numeric; no command argument, page content, path, or error string persists.
  if (typeof output === 'string' && output.length <= 65_536) {
    try {
      const envelope = readCodexRecord(JSON.parse(output))
      if (envelope?.ok === false) {
        return readCodexRecord(envelope.error)?.code
      } else if (envelope?.ok === undefined && typeof envelope?.retryable === 'boolean') {
        return envelope.code
      }
    } catch {
      // Non-JSON and truncated output remain unknown failures.
    }
  }
  return undefined
}

function safeAssistantTurnProfileIntegerSum(
  left: number,
  right: number,
): number | null {
  const result = left + right
  return Number.isSafeInteger(result) ? result : null
}

function readAssistantTurnProfileUtf8Bytes(value: unknown): number {
  let serialized: string
  if (typeof value === 'string') {
    serialized = value
  } else if (value === null || value === undefined) {
    serialized = ''
  } else {
    try {
      serialized = JSON.stringify(value) ?? ''
    } catch {
      serialized = ''
    }
  }
  return Buffer.byteLength(serialized, 'utf8')
}

function findAssistantCodexTurnStartedEventIndex(input: {
  rawEvents: readonly unknown[]
  turnId: string | null
}): number | null {
  let fallbackIndex: number | null = null

  for (let index = 0; index < input.rawEvents.length; index += 1) {
    const notification = readCodexServerNotification(input.rawEvents[index])
    if (notification?.method !== 'turn/started') {
      continue
    }

    fallbackIndex ??= index
    if (input.turnId === null) {
      return index
    }

    const eventTurnId = readCodexNonEmptyString(
      readCodexRecord(notification.params.turn)?.id,
    )
    if (eventTurnId === input.turnId) {
      return index
    }
  }

  return fallbackIndex
}

function findAssistantCodexCurrentTurnOutputEventIndex(input: {
  rawEvents: readonly unknown[]
  turnId: string | null
  turnStartedEventIndex: number | null
}): number | null {
  const startIndex = input.turnStartedEventIndex ?? 0
  for (let index = startIndex; index < input.rawEvents.length; index += 1) {
    const notification = readCodexServerNotification(input.rawEvents[index])
    if (
      !notification ||
      (
        input.turnId !== null &&
        readCodexNotificationTurnId(notification) !== input.turnId
      )
    ) {
      continue
    }

    if (isAssistantCodexCurrentTurnOutputNotification(notification)) {
      return index
    }
  }

  return null
}

function readCodexNotificationTurnId(
  notification: NonNullable<ReturnType<typeof readCodexServerNotification>>,
): string | null {
  return readCodexNonEmptyString(notification.params.turnId) ??
    readCodexNonEmptyString(readCodexRecord(notification.params.turn)?.id)
}

function isAssistantCodexCurrentTurnOutputNotification(
  notification: NonNullable<ReturnType<typeof readCodexServerNotification>>,
): boolean {
  if (
    notification.method === 'item/agentMessage/delta' ||
    notification.method === 'item/plan/delta' ||
    notification.method === 'item/reasoning/summaryPartAdded' ||
    notification.method === 'item/reasoning/summaryTextDelta' ||
    notification.method === 'item/reasoning/textDelta' ||
    notification.method === 'rawResponseItem/completed'
  ) {
    return true
  }

  if (
    notification.method !== 'item/started' &&
    notification.method !== 'item/completed'
  ) {
    return false
  }

  const itemType = readCodexNonEmptyString(
    readCodexRecord(notification.params.item)?.type,
  )
  return itemType === 'agentMessage' ||
    itemType === 'collabAgentToolCall' ||
    itemType === 'commandExecution' ||
    itemType === 'contextCompaction' ||
    itemType === 'dynamicToolCall' ||
    itemType === 'fileChange' ||
    itemType === 'imageView' ||
    itemType === 'mcpToolCall' ||
    itemType === 'plan' ||
    itemType === 'reasoning' ||
    itemType === 'webSearch'
}

export function isAssistantCodexTokenUsageEventType(
  eventType: string | null,
): boolean {
  return eventType === 'thread/tokenUsage/updated'
}

function readAssistantCodexTokenUsagePairFromEvent(
  rawEvent: unknown,
): Omit<AssistantCodexTokenUsageEvent, 'index'> | null {
  const notification = readCodexServerNotification(rawEvent)
  if (notification?.method !== 'thread/tokenUsage/updated') {
    return null
  }

  const threadId = readCodexNonEmptyString(notification.params.threadId)
  const turnId = readCodexNonEmptyString(notification.params.turnId)
  const tokenUsage = readCodexThreadTokenUsage(notification.params.tokenUsage)
  if (!threadId || !turnId || !tokenUsage) {
    return null
  }

  return {
    last: tokenUsage.last,
    threadId,
    tokenUsage,
    total: tokenUsage.total,
    turnId,
  }
}

function resolveAssistantCodexThreadTokenUsageTotalDelta(
  events: ReadonlyArray<Pick<AssistantCodexTokenUsageEvent, 'last' | 'total'>>,
): CodexTokenUsageBreakdown | null {
  const first = events[0]
  const final = events.at(-1)
  if (!first || !final) {
    return null
  }

  const priorThreadBaseline = subtractCodexTokenUsage(
    first.total,
    first.last,
  )
  return subtractCodexTokenUsage(final.total, priorThreadBaseline)
}

function subtractCodexTokenUsage(
  minuend: CodexTokenUsageBreakdown,
  subtrahend: CodexTokenUsageBreakdown,
): CodexTokenUsageBreakdown {
  return {
    ...((minuend.cacheWrite12hInputTokens ?? 0) > (subtrahend.cacheWrite12hInputTokens ?? 0)
      ? { cacheWrite12hInputTokens: (minuend.cacheWrite12hInputTokens ?? 0) - (subtrahend.cacheWrite12hInputTokens ?? 0) }
      : {}),
    cacheWriteInputTokens: Math.max(
      0,
      minuend.cacheWriteInputTokens - subtrahend.cacheWriteInputTokens,
    ),
    cachedInputTokens: Math.max(
      0,
      minuend.cachedInputTokens - subtrahend.cachedInputTokens,
    ),
    inputTokens: Math.max(0, minuend.inputTokens - subtrahend.inputTokens),
    outputTokens: Math.max(0, minuend.outputTokens - subtrahend.outputTokens),
    reasoningOutputTokens: Math.max(
      0,
      minuend.reasoningOutputTokens - subtrahend.reasoningOutputTokens,
    ),
    totalTokens: Math.max(0, minuend.totalTokens - subtrahend.totalTokens),
  }
}

export interface CodexSubagentTurnTokenUsageSample {
  firstEvent: unknown
  lastEvent: unknown
  occurredAt: string
  providerRequestOutcome: AssistantProviderRequestOutcome
  threadId: string
  turnId: string
}

export function extractCodexSubagentUsageDrafts(input: {
  modelProvider: string | null
  ordinalStart: number
  parentModel?: string | null
  serviceTier?: AssistantProviderServiceTier | null
  subagentTokenUsageByTurn: ReadonlyMap<
    string,
    CodexSubagentTurnTokenUsageSample
  >
}): AssistantProviderUsageDraft[] {
  if (input.subagentTokenUsageByTurn.size === 0) {
    return []
  }

  const drafts: AssistantProviderUsageDraft[] = []
  let ordinal = input.ordinalStart

  for (const sample of input.subagentTokenUsageByTurn.values()) {
    const draft = buildCodexSubagentUsageDraft({
      metadata: {
        model: input.parentModel ?? null,
        modelProvider: input.modelProvider,
        serviceTier: input.serviceTier ?? null,
      },
      ordinal,
      sample,
    })
    if (draft) {
      drafts.push(draft)
      ordinal += 1
    }
  }

  return drafts
}

export function buildCodexSubagentUsageDraft(input: {
  metadata: {
    model: string | null
    modelProvider: string | null
    serviceTier: AssistantProviderServiceTier | null
  }
  ordinal: number
  sample: CodexSubagentTurnTokenUsageSample
}): AssistantProviderUsageDraft | null {
  const pairs = (
    input.sample.firstEvent === input.sample.lastEvent
      ? [input.sample.firstEvent]
      : [input.sample.firstEvent, input.sample.lastEvent]
  ).flatMap((event) => {
    const pair = readAssistantCodexTokenUsagePairFromEvent(event)
    return pair &&
      pair.threadId === input.sample.threadId &&
      pair.turnId === input.sample.turnId
      ? [pair]
      : []
  })
  const usage = resolveAssistantCodexThreadTokenUsageTotalDelta(pairs)
  if (!usage) {
    return null
  }

  const rawUsageJson = sanitizeCodexUsage(usage)
  return {
    occurredAt: input.sample.occurredAt,
    provider: 'codex-cli',
    providerRequestOrdinal: input.ordinal,
    providerRequestOutcome: input.sample.providerRequestOutcome,
    usage: {
      apiKeyEnv: null,
      baseUrl: null,
      cacheWriteTokens: usage.cacheWriteInputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      providerMetadataJson: null,
      providerName: resolveAssistantCodexUsageProviderName(
        input.metadata.modelProvider,
      ),
      providerRequestId: null,
      rawUsageJson,
      rawUsageJsonHash: hashAssistantProviderStableJson(rawUsageJson),
      reasoningTokens: usage.reasoningOutputTokens,
      requestedModel: input.metadata.model,
      servedModel: input.metadata.model,
      tokenPricingBasis: resolveCodexAssistantProviderTokenPricingBasis({
        model: input.metadata.model,
        modelProvider: input.metadata.modelProvider,
        serviceTier: input.metadata.serviceTier,
      }),
      totalTokens: usage.totalTokens,
      usageExtractionSourcePath: 'subagent.turn.tokenUsage.total.delta',
      usageExtractionVersion: CODEX_USAGE_EXTRACTION_VERSION,
    },
  }
}

export function resolveCodexAssistantProviderTokenPricingBasis(input: {
  model: string | null
  modelProvider: string | null
  serviceTier?: AssistantProviderServiceTier | null
}): AssistantUsageTokenPricingBasis {
  return resolveHostedAiUsageTokenPricingBasis({
    model: input.model,
    providerName: resolveAssistantCodexUsageProviderName(input.modelProvider),
    serviceTier: input.serviceTier ?? null,
  })
}

function findAssistantCodexCompletionEvent(
  rawEvents: readonly unknown[],
): ReturnType<typeof readCodexServerNotification> {
  for (let index = rawEvents.length - 1; index >= 0; index -= 1) {
    const notification = readCodexServerNotification(rawEvents[index])
    if (notification?.method === 'turn/completed') {
      return notification
    }
  }

  return null
}

function readAssistantProviderString(
  ...values: unknown[]
): string | null {
  for (const value of values) {
    if (typeof value !== 'string') {
      continue
    }

    const normalized = value.trim()

    if (normalized.length > 0) {
      return normalized
    }
  }

  return null
}

function readAssistantProviderInteger(
  record: Record<string, unknown> | null | undefined,
  ...keys: string[]
): number | null {
  if (!record) {
    return null
  }

  for (const key of keys) {
    const value = record[key]

    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      return value
    }
  }

  return null
}

export function hashAssistantProviderStableJson(value: unknown): string {
  return `sha256:${createHash('sha256')
    .update(stableStringifyAssistantProviderJson(value))
    .digest('hex')}`
}

function stableStringifyAssistantProviderJson(value: unknown): string {
  return JSON.stringify(sortAssistantProviderJson(value))
}

function sortAssistantProviderJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => sortAssistantProviderJson(entry))
  }

  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return Object.keys(record)
      .sort()
      .reduce<Record<string, unknown>>((result, key) => {
        result[key] = sortAssistantProviderJson(record[key])
        return result
      }, {})
  }

  return value
}
