import { toolFailureDiagnostic, type ToolFailureDiagnostic } from './tool-failure-diagnostics.js'
import { randomUUID } from 'node:crypto'

import {
  resolveAssistantVoiceOption,
  type AssistantVoiceOptionId,
} from '@murphai/contracts'
import {
  normalizeHostedAiUsageAllowanceElevenLabsTtsModelId,
} from '@murphai/hosted-execution/runtime-control'
import {
  assistantVoiceMemoMusicModelId,
  assistantVoiceMemoMusicOutputFormat,
  assistantVoiceMemoSpeechOutputFormat,
  type AssistantResponseMedia,
  type AssistantVoiceMemoGeneration,
} from '@murphai/operator-config/assistant-cli-contracts'
import {
  HOSTED_ELEVENLABS_MUSIC_SUBSCRIPTION_REQUIRED_MESSAGE,
  resolveElevenLabsApiKey,
  resolveElevenLabsModelId,
  resolveElevenLabsVoiceId,
} from '@murphai/operator-config/elevenlabs-runtime'
import {
  describeVaultCliFailure,
  VaultCliError,
} from '@murphai/operator-config/vault-cli-errors'

import { normalizeNullableString } from '../assistant/shared.js'
import { createManagedLinqVoiceMemoRuntimeFromEnv } from './managed-voice-memo-runtime.js'

export { createManagedLinqVoiceMemoRuntimeFromEnv }

export interface GenerateVoiceMemoToolArgs {
  text: string
  /** One-off roster voice explicitly named by the current user for this memo or test. */
  userRequestedVoiceOptionId?: AssistantVoiceOptionId | null
}

export interface GenerateSongToolArgs {
  durationSeconds: number
  instrumental: boolean
  prompt: string
}

export interface GenerateVoiceMemoToolResult {
  failureDiagnostic?: ToolFailureDiagnostic
  responseMedia?: AssistantResponseMedia[]
  rpcSuccess: boolean
  rpcText: string
}

export type VoiceMemoDeliveryChannel = 'linq' | 'telegram'

type VoiceMemoPhaseTimingMedia = Readonly<{
  mediaKind: 'song' | 'voice_memo'
}>

export type VoiceMemoPhaseTiming = VoiceMemoPhaseTimingMedia &
  (
    | Readonly<{
        deliveryMode: 'deferred'
        generationDurationMs?: never
        outcome: 'deferred'
        terminalPhase: 'delivery'
        uploadDurationMs?: never
      }>
    | Readonly<{
        deliveryMode: 'synchronous'
        generationDurationMs: number
        outcome: 'aborted' | 'generation_failed' | 'invalid_audio'
        terminalPhase: 'generation'
        uploadDurationMs?: never
      }>
    | Readonly<{
        deliveryMode: 'synchronous'
        generationDurationMs: number
        outcome: 'aborted' | 'succeeded' | 'upload_failed'
        terminalPhase: 'upload'
        uploadDurationMs: number
      }>
  )

export type VoiceMemoPhaseTimingRecorder = (
  timing: VoiceMemoPhaseTiming,
) => void

export interface VoiceMemoElevenLabsRuntimeConfig {
  apiKeyAvailable: boolean
  defaultVoiceId?: string | null
  modelId: string | null
  voiceId: string | null
}

export type VoiceMemoToolRuntimeFailure =
  | {
      kind: 'generation_failed'
      detail: string | null
    }
  | {
      kind: 'invalid_audio'
    }
  | {
      kind: 'upload_failed'
      detail: string | null
    }
  | {
      kind: 'missing_configuration'
      variable: 'ELEVENLABS_API_KEY' | 'LINQ_API_TOKEN'
    }

export type VoiceMemoToolRuntimeResult =
  | {
      attachmentId: string
      filename: string
      ok?: true
    }
  | {
      failure: VoiceMemoToolRuntimeFailure
      ok: false
    }

export type VoiceMemoToolRuntime =
  | {
      elevenLabs: VoiceMemoElevenLabsRuntimeConfig
      kind: 'telegram'
    }
  | {
      elevenLabs: VoiceMemoElevenLabsRuntimeConfig
      generateAndUpload(input: {
        filenameBase: string
        generation: AssistantVoiceMemoGeneration
        recordPhaseTiming?: VoiceMemoPhaseTimingRecorder
        signal?: AbortSignal | null
      }): Promise<VoiceMemoToolRuntimeResult>
      kind: 'linq'
    }

export function createVoiceMemoToolRuntimeFromEnv(input: {
  env: NodeJS.ProcessEnv
  fetchImpl: typeof fetch
  preferredVoiceId?: string | null
  publicFetchImpl?: typeof fetch | null
  voiceMemoDeliveryChannel?: VoiceMemoDeliveryChannel | null
}): VoiceMemoToolRuntime | null {
  if (input.voiceMemoDeliveryChannel === 'linq') {
    return createManagedLinqVoiceMemoRuntimeFromEnv(input)
  }
  if (input.voiceMemoDeliveryChannel !== 'telegram') {
    return null
  }

  const defaultVoiceId = resolveElevenLabsVoiceId(input.env)
  return {
    elevenLabs: {
      apiKeyAvailable: resolveElevenLabsApiKey(input.env) !== null,
      defaultVoiceId,
      modelId: normalizeHostedAiUsageAllowanceElevenLabsTtsModelId(
        resolveElevenLabsModelId(input.env),
      ),
      voiceId:
        normalizeNullableString(input.preferredVoiceId) ?? defaultVoiceId,
    },
    kind: 'telegram',
  }
}

export async function executeGenerateVoiceMemoTool(input: {
  abortSignal?: AbortSignal | null
  args: GenerateVoiceMemoToolArgs
  currentResponseMedia?: readonly AssistantResponseMedia[] | null
  recordPhaseTiming?: VoiceMemoPhaseTimingRecorder | null
  runtime?: VoiceMemoToolRuntime | null
}): Promise<GenerateVoiceMemoToolResult> {
  const mediaConflict = rejectIfResponseMediaConflicts(
    input.currentResponseMedia ?? [],
    'voice memo',
  )
  if (mediaConflict) {
    return mediaConflict
  }

  const runtime = input.runtime ?? null
  if (!runtime) {
    return unavailableVoiceMemoResult('voice memo')
  }

  const preflight = validateElevenLabsApiKeyPrecondition(runtime, 'voice memo')
  if (preflight) {
    return preflight
  }

  const voiceId = resolveVoiceMemoVoiceId({
    args: input.args,
    runtime,
  })
  if (!voiceId) {
    return {
      failureDiagnostic: toolFailureDiagnostic('unavailable'),
      rpcSuccess: false,
      rpcText: 'No voice is configured for voice memos on this deployment, so no voice memo was made. Reply in text.',
    }
  }

  const modelId = runtime.elevenLabs.modelId
  if (!modelId) {
    return {
      failureDiagnostic: toolFailureDiagnostic('unavailable'),
      rpcSuccess: false,
      rpcText: 'No supported speech model is configured for voice memos on this deployment, so no voice memo was made. Reply in text.',
    }
  }

  return await executeGeneratedVoiceMemo({
    filenameBase: `voice-memo-${randomUUID()}`,
    generation: {
      kind: 'elevenlabs_speech',
      modelId,
      outputFormat: assistantVoiceMemoSpeechOutputFormat,
      text: input.args.text,
      voiceId,
    },
    recordPhaseTiming: input.recordPhaseTiming ?? null,
    runtime,
    signal: input.abortSignal ?? null,
  })
}

function resolveVoiceMemoVoiceId(input: {
  args: GenerateVoiceMemoToolArgs
  runtime: VoiceMemoToolRuntime
}): string | null {
  const userRequestedVoiceOptionId =
    input.args.userRequestedVoiceOptionId ?? null
  if (userRequestedVoiceOptionId !== null) {
    const voiceOption = resolveAssistantVoiceOption(userRequestedVoiceOptionId)
    if (!voiceOption) {
      return null
    }

    return normalizeNullableString(voiceOption.elevenLabsVoiceId) ??
      normalizeNullableString(input.runtime.elevenLabs.defaultVoiceId)
  }

  return input.runtime.elevenLabs.voiceId
}

export async function executeGenerateSongTool(input: {
  abortSignal?: AbortSignal | null
  args: GenerateSongToolArgs
  conversationScope?: 'direct' | 'group' | 'unverified-external' | null
  env?: NodeJS.ProcessEnv
  currentResponseMedia?: readonly AssistantResponseMedia[] | null
  recordPhaseTiming?: VoiceMemoPhaseTimingRecorder | null
  runtime?: VoiceMemoToolRuntime | null
}): Promise<GenerateVoiceMemoToolResult> {
  const mediaConflict = rejectIfResponseMediaConflicts(
    input.currentResponseMedia ?? [],
    'song',
  )
  if (mediaConflict) {
    return mediaConflict
  }

  const runtime = input.runtime ?? null
  if (!runtime) {
    return unavailableVoiceMemoResult('song')
  }

  const preflight = validateElevenLabsApiKeyPrecondition(runtime, 'song')
  if (preflight) {
    return preflight
  }

  return await executeGeneratedVoiceMemo({
    conversationScope: input.conversationScope ?? null,
    filenameBase: `song-${randomUUID()}`,
    generation: {
      durationMs: input.args.durationSeconds * 1_000,
      forceInstrumental: input.args.instrumental,
      kind: 'elevenlabs_music',
      modelId: assistantVoiceMemoMusicModelId,
      outputFormat: assistantVoiceMemoMusicOutputFormat,
      prompt: input.args.prompt,
    },
    recordPhaseTiming: input.recordPhaseTiming ?? null,
    runtime,
    signal: input.abortSignal ?? null,
  })
}

async function executeGeneratedVoiceMemo(input: {
  conversationScope?: 'direct' | 'group' | 'unverified-external' | null
  filenameBase: string
  generation: AssistantVoiceMemoGeneration
  recordPhaseTiming: VoiceMemoPhaseTimingRecorder | null
  runtime: VoiceMemoToolRuntime
  signal: AbortSignal | null
}): Promise<GenerateVoiceMemoToolResult> {
  const { label, mediaKind, transcript } = describeVoiceMemoGeneration(
    input.generation,
  )
  const filename = `${input.filenameBase}.mp3`
  if (input.runtime.kind === 'telegram') {
    recordVoiceMemoPhaseTiming(input.recordPhaseTiming, {
      deliveryMode: 'deferred',
      mediaKind,
      outcome: 'deferred',
      terminalPhase: 'delivery',
    })
    return {
      responseMedia: [
        {
          kind: 'voice_memo',
          filename,
          transcript,
          transport: {
            generation: input.generation,
            kind: 'telegram_generation',
          },
        },
      ],
      rpcSuccess: true,
      rpcText: `generated ${label} attached to the final response`,
    }
  }

  let runtimeResult: VoiceMemoToolRuntimeResult
  try {
    runtimeResult = await input.runtime.generateAndUpload({
      filenameBase: input.filenameBase,
      generation: input.generation,
      ...(input.recordPhaseTiming
        ? {
            recordPhaseTiming: (timing: VoiceMemoPhaseTiming) => {
              recordVoiceMemoPhaseTiming(input.recordPhaseTiming, timing)
            },
          }
        : {}),
      signal: input.signal,
    })
  } catch (error) {
    if (isAbortError(error)) {
      throw error
    }
    if (
      error instanceof VaultCliError &&
      error.code === 'ELEVENLABS_MUSIC_SUBSCRIPTION_REQUIRED'
    ) {
      return {
        failureDiagnostic: toolFailureDiagnostic('authority_rejected', error),
        rpcSuccess: false,
        rpcText: formatMusicSubscriptionRequiredMessage(input.conversationScope),
      }
    }
    return {
      failureDiagnostic: toolFailureDiagnostic('handler_exception', error),
      rpcSuccess: false,
      rpcText: appendFailureDetail(
        `${label} generated but Linq attachment upload failed`,
        warnVoiceMemoFailure(`${label} Linq attachment upload`, error),
      ),
    }
  }

  if (runtimeResult.ok === false) {
    return {
      failureDiagnostic: voiceMemoRuntimeFailureDiagnostic(runtimeResult.failure),
      rpcSuccess: false,
      rpcText: describeVoiceMemoRuntimeFailure(
        label,
        runtimeResult.failure,
        input.conversationScope,
      ),
    }
  }

  return {
    responseMedia: [
      {
        kind: 'voice_memo',
        filename: runtimeResult.filename,
        transcript,
        transport: {
          attachmentId: runtimeResult.attachmentId,
          kind: 'linq_attachment',
        },
      },
    ],
    rpcSuccess: true,
    rpcText: `generated ${label} attached to the final response`,
  }
}

type VoiceMemoGenerationLabel = 'song' | 'voice memo'

const GROUP_MUSIC_SUBSCRIPTION_REQUIRED_MESSAGE =
  'Song generation in a group requires paid group funding (a subscribed group owner, active group sponsorship, or purchased group credits). Group text chat still works within its remaining allowance.'

function formatMusicSubscriptionRequiredMessage(
  conversationScope?: 'direct' | 'group' | 'unverified-external' | null,
): string {
  return conversationScope === 'group'
    ? GROUP_MUSIC_SUBSCRIPTION_REQUIRED_MESSAGE
    : HOSTED_ELEVENLABS_MUSIC_SUBSCRIPTION_REQUIRED_MESSAGE
}

function isMusicSubscriptionRequiredRuntimeFailure(
  failure: VoiceMemoToolRuntimeFailure,
): boolean {
  if (failure.kind !== 'generation_failed' || !failure.detail) {
    return false
  }
  return (
    failure.detail.includes('ELEVENLABS_MUSIC_SUBSCRIPTION_REQUIRED') ||
    failure.detail.includes('MURPH_MUSIC_SUBSCRIPTION_REQUIRED')
  )
}

function describeVoiceMemoRuntimeFailure(
  label: VoiceMemoGenerationLabel,
  failure: VoiceMemoToolRuntimeFailure,
  conversationScope?: 'direct' | 'group' | 'unverified-external' | null,
): string {
  if (isMusicSubscriptionRequiredRuntimeFailure(failure)) {
    return formatMusicSubscriptionRequiredMessage(conversationScope)
  }
  switch (failure.kind) {
    case 'generation_failed':
      return appendFailureDetail(`${label} generation failed`, failure.detail)
    case 'invalid_audio':
      return `${label} generation returned invalid audio data`
    case 'upload_failed':
      return appendFailureDetail(
        `${label} generated but Linq attachment upload failed`,
        failure.detail,
      )
    case 'missing_configuration':
      return failure.variable === 'LINQ_API_TOKEN'
        ? `${label} generated but attachment upload is not set up on this deployment, so nothing was attached`
        : `${label} generation is not set up on this deployment, so nothing was generated`
  }
}

function rejectIfResponseMediaConflicts(
  currentResponseMedia: readonly AssistantResponseMedia[],
  label: VoiceMemoGenerationLabel,
): GenerateVoiceMemoToolResult | null {
  if (currentResponseMedia.length === 0) {
    return null
  }
  return {
    failureDiagnostic: toolFailureDiagnostic('conflict'),
    rpcSuccess: false,
    rpcText: `${label} generation cannot be combined with other response media`,
  }
}

function validateElevenLabsApiKeyPrecondition(
  runtime: VoiceMemoToolRuntime,
  label: VoiceMemoGenerationLabel,
): GenerateVoiceMemoToolResult | null {
  if (!runtime.elevenLabs.apiKeyAvailable) {
    return {
      failureDiagnostic: toolFailureDiagnostic('unavailable'),
      rpcSuccess: false,
      rpcText: `${label} generation is not set up on this deployment, so nothing was generated`,
    }
  }
  return null
}

function unavailableVoiceMemoResult(
  label: VoiceMemoGenerationLabel,
): GenerateVoiceMemoToolResult {
  return {
    failureDiagnostic: toolFailureDiagnostic('unavailable'),
    rpcSuccess: false,
    rpcText: `${label} generation is only available for deliverable iMessage or Telegram replies`,
  }
}

/**
 * Logs an unexpected delivery-adapter failure and returns its secret-safe
 * summary for the model-visible RPC result.
 */
function warnVoiceMemoFailure(operation: string, error: unknown): string | null {
  const failure = describeVaultCliFailure(error)
  console.warn(`Assistant ${operation} failed.`, {
    failure: failure ?? 'unknown',
    errorName: error instanceof Error ? error.name : typeof error,
  })
  return failure
}

function appendFailureDetail(rpcText: string, failure: string | null): string {
  return failure === null ? rpcText : `${rpcText}: ${failure}`
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function recordVoiceMemoPhaseTiming(
  recorder: VoiceMemoPhaseTimingRecorder | null,
  timing: VoiceMemoPhaseTiming,
): void {
  if (!recorder) {
    return
  }
  try {
    recorder(timing)
  } catch {
    // Phase timing is diagnostic-only and must not change tool behavior.
  }
}

function describeVoiceMemoGeneration(
  generation: AssistantVoiceMemoGeneration,
): {
  label: VoiceMemoGenerationLabel
  mediaKind: VoiceMemoPhaseTiming['mediaKind']
  transcript: string | null
} {
  switch (generation.kind) {
    case 'elevenlabs_speech':
      return {
        label: 'voice memo',
        mediaKind: 'voice_memo',
        transcript: generation.text,
      }
    case 'elevenlabs_music':
      return { label: 'song', mediaKind: 'song', transcript: null }
  }
}

function voiceMemoRuntimeFailureDiagnostic(
  failure: VoiceMemoToolRuntimeFailure,
): ToolFailureDiagnostic {
  if (isMusicSubscriptionRequiredRuntimeFailure(failure)) {
    return toolFailureDiagnostic('authority_rejected')
  }
  switch (failure.kind) {
    case 'missing_configuration':
      return toolFailureDiagnostic('unavailable')
    case 'invalid_audio':
      return toolFailureDiagnostic('invalid_result')
    case 'upload_failed':
      return { failureStage: 'delivery', failureReason: 'reported_failure' }
    case 'generation_failed':
      return { failureStage: 'execution', failureReason: 'reported_failure' }
  }
}
