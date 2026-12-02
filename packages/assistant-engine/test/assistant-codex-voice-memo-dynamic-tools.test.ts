import { readTestMurphDynamicToolRequest } from './support/codex-app-server.ts'
import { describe, expect, it, vi } from 'vitest'

import { ELEVENLABS_TTS_MAX_TEXT_LENGTH } from '@murphai/operator-config/elevenlabs-runtime'

import {
  executeMurphDynamicToolRequest,
} from '../src/assistant-codex/dynamic-tools.ts'
import {
  parseGenerateVoiceMemoArguments,
} from '../src/assistant-codex/dynamic-tools/generate-voice-memo.ts'
import { resolveMurphDynamicTools } from '../src/assistant-codex/dynamic-tool-catalog.ts'
import type {
  VoiceMemoToolRuntime,
} from '../src/assistant-codex/generate-voice-memo-tool.ts'

type LinqVoiceMemoRuntime = Extract<
  VoiceMemoToolRuntime,
  { kind: 'linq' }
>

function createLinqRuntime(
  generateAndUpload: LinqVoiceMemoRuntime['generateAndUpload'],
): LinqVoiceMemoRuntime {
  return {
    elevenLabs: {
      apiKeyAvailable: true,
      modelId: 'eleven_multilingual_v2',
      voiceId: 'voice_default',
    },
    generateAndUpload,
    kind: 'linq',
  }
}

describe('murph.generate_voice_memo dynamic tool execution', () => {
  it('advertises expressive cues only for an available v4 voice tool and preserves cue text', () => {
    for (const modelId of ['eleven_v4', 'eleven_multilingual_v2', undefined]) {
      const tool = resolveMurphDynamicTools({
        voiceMemoGenerationAvailable: true,
        voiceMemoModelId: modelId,
      }).find((candidate) => candidate.name === 'generate_voice_memo')!
      const schema = JSON.stringify(tool.inputSchema)
      expect(schema.includes('[yawning]')).toBe(modelId === 'eleven_v4')
      expect(tool.inputSchema).toMatchObject({
        properties: { text: { maxLength: 1_000 }, userRequestedVoice: expect.any(Object) },
      })
      expect(tool.inputSchema.properties).not.toHaveProperty('voice')
      expect(tool.inputSchema.properties).not.toHaveProperty('voiceId')
    }
    expect(resolveMurphDynamicTools({ voiceMemoModelId: 'eleven_v4' })
      .some((tool) => tool.name === 'generate_voice_memo')).toBe(false)
    expect(parseGenerateVoiceMemoArguments({ text: '[yawning] Time to wind down.' })).toEqual({
      ok: true,
      args: { text: '[yawning] Time to wind down.', userRequestedVoiceOptionId: null },
    })
  })

  it.each([
    { selection: {}, expectedVoice: 'turn_voice' },
    { selection: { userRequestedVoice: 'country' }, expectedVoice: 'Bj9UqZbhQsanLzgalpEG' },
    { selection: { userRequestedVoice: 'upbeat' }, expectedVoice: 'tnSpp4vdxKPjI9w0GnoV' },
    { selection: { userRequestedVoice: 'classic' }, expectedVoice: 'configured_voice' },
    { selection: { voice: 'country' }, expectedVoice: null },
    { selection: { voiceId: 'country' }, expectedVoice: null },
  ])('resolves voice selection $selection through the tool dispatcher', async ({ selection, expectedVoice }) => {
    const request = readTestMurphDynamicToolRequest({
      method: 'item/tool/call',
      params: {
        namespace: 'murph',
        tool: 'generate_voice_memo',
        arguments: { text: 'Practice starts at noon.', ...selection },
      },
    })
    if (!request) throw new Error('Expected the voice memo tool to accept the RPC method.')
    const fetchImpl = vi.fn<typeof fetch>()
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl,
      nextUsageOrdinal: () => 0,
      progressDelivery: null,
      request,
      voiceMemoRuntime: {
        kind: 'telegram',
        elevenLabs: {
          apiKeyAvailable: true,
          defaultVoiceId: 'configured_voice',
          modelId: 'eleven_multilingual_v2',
          voiceId: 'turn_voice',
        },
      },
    })

    expect(fetchImpl).not.toHaveBeenCalled()
    if (expectedVoice === null) {
      expect(result.rpcResult.success).toBe(false)
      expect(JSON.parse(result.rpcResult.contentItems[0]?.text ?? '')).toMatchObject({
        error: 'invalid_generate_voice_memo_arguments',
      })
      expect(result.responseMediaPatch).toBeUndefined()
    } else {
      expect(result.rpcResult.success).toBe(true)
      expect(result.responseMediaPatch).toMatchObject({
        op: 'append',
        media: [{
          transcript: 'Practice starts at noon.',
          transport: { kind: 'telegram_generation', generation: { voiceId: expectedVoice } },
        }],
      })
    }
  })

  it('returns allowed item kinds without executing unsupported media', async () => {
    const privateFilename = 'synthetic-private-memo.mp3'
    const privateAttachmentId = 'synthetic-private-attachment-ref'
    const request = readTestMurphDynamicToolRequest({
      id: 10,
      method: 'item/tool/call',
      params: {
        arguments: {
          media: [
            {
              kind: 'voice_memo',
              filename: privateFilename,
              transport: {
                attachmentId: privateAttachmentId,
                kind: 'linq_attachment',
              },
            },
          ],
        },
        namespace: 'murph',
        tool: 'attach_response_media',
      },
    })
    const fetchImpl = vi.fn<typeof fetch>()
    const nextUsageOrdinal = vi.fn(() => 99)
    const generateAndUpload = vi.fn<LinqVoiceMemoRuntime['generateAndUpload']>()

    expect(request).toMatchObject({
      kind: 'invalid-tool-arguments', errorCode: 'invalid_response_media_arguments',
    })

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl,
      nextUsageOrdinal,
      progressDelivery: null,
      request: request!,
      voiceMemoRuntime: createLinqRuntime(generateAndUpload),
    })

    const feedback = result.rpcResult.contentItems[0]?.text ?? ''
    expect(result.rpcResult.success).toBe(false)
    expect(JSON.parse(feedback)).toMatchObject({
      error: 'invalid_response_media_arguments',
      validationIssues: [expect.objectContaining({
        code: 'invalid_union',
        path: ['media', 0, 'kind'],
      })],
    })
    expect(feedback).not.toContain('voice_memo')
    expect(feedback).not.toContain('image/jpeg')
    expect(feedback).toContain('vault_image')
    expect(feedback).not.toContain(privateFilename)
    expect(feedback).not.toContain(privateAttachmentId)
    expect(feedback).not.toContain('filename')
    expect(feedback).not.toContain('transport')
    expect(feedback).not.toContain('"received"')
    expect(result.responseMediaPatch).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(nextUsageOrdinal).not.toHaveBeenCalled()
    expect(generateAndUpload).not.toHaveBeenCalled()
  })

  it.each([
    'http://synthetic-private.example.test/catalog/private-file.png?token=private',
    'https://synthetic-private.example.test/_next/image?url=https%3A%2F%2Fcdn.example.test%2Fprivate-file.png&w=800&q=75',
  ])('returns actionable URL recovery without executing invalid public media: %s', async (privateUrl) => {
    const request = readTestMurphDynamicToolRequest({
      id: 15,
      method: 'item/tool/call',
      params: {
        arguments: {
          media: [{ kind: 'image', url: privateUrl }],
        },
        namespace: 'murph',
        tool: 'attach_response_media',
      },
    })
    const fetchImpl = vi.fn<typeof fetch>()
    const nextUsageOrdinal = vi.fn(() => 99)
    const generateAndUpload = vi.fn<LinqVoiceMemoRuntime['generateAndUpload']>()

    expect(request).toMatchObject({
      kind: 'invalid-tool-arguments', errorCode: 'invalid_response_media_arguments',
    })

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl,
      nextUsageOrdinal,
      progressDelivery: null,
      request: request!,
      voiceMemoRuntime: createLinqRuntime(generateAndUpload),
    })

    const feedback = result.rpcResult.contentItems[0]?.text ?? ''
    expect(result.rpcResult.success).toBe(false)
    expect(JSON.parse(feedback)).toMatchObject({
      error: 'invalid_response_media_arguments',
      validationIssues: [expect.objectContaining({
        code: 'custom',
        params: { murphExpectedShape: 'public_https_image_url' },
        path: ['media', 0, 'url'],
      })],
    })
    expect(feedback).not.toContain(privateUrl)
    expect(feedback).not.toContain('synthetic-private.example.test')
    expect(feedback).not.toContain('private-file.png')
    expect(feedback).not.toContain('token=private')
    expect(feedback).not.toContain('"received"')
    expect(feedback).toContain('without credentials, query strings, or fragments')
    expect(feedback).toContain('original public image URL')
    expect(feedback).toContain('send_vault_file')
    expect(feedback).toContain('approval')
    expect(result.responseMediaPatch).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(nextUsageOrdinal).not.toHaveBeenCalled()
    expect(generateAndUpload).not.toHaveBeenCalled()
  })

  it('returns an invalid-arguments result for malformed voice memo tool calls', async () => {
    const privateMarker = 'synthetic-private-voice-marker'
    const request = readTestMurphDynamicToolRequest({
      id: 11,
      method: 'item/tool/call',
      params: {
        arguments: {
          modelId: 'eleven_monolingual_v1',
          text: { privateMarker },
        },
        namespace: 'murph',
        tool: 'generate_voice_memo',
      },
    })
    const fetchImpl = vi.fn<typeof fetch>()
    const nextUsageOrdinal = vi.fn(() => 99)
    const generateAndUpload = vi.fn<LinqVoiceMemoRuntime['generateAndUpload']>()

    expect(request).toMatchObject({
      kind: 'invalid-tool-arguments', errorCode: 'invalid_generate_voice_memo_arguments',
    })

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl,
      nextUsageOrdinal,
      progressDelivery: null,
      request: request!,
      voiceMemoRuntime: createLinqRuntime(generateAndUpload),
    })

    const feedback = result.rpcResult.contentItems[0]?.text ?? ''
    expect(result.rpcResult.success).toBe(false)
    expect(JSON.parse(feedback)).toMatchObject({
      error: 'invalid_generate_voice_memo_arguments',
      validationIssues: expect.arrayContaining([
        expect.objectContaining({
          code: 'invalid_type',
          expected: 'string',
          path: ['text'],
        }),
        expect.objectContaining({
          code: 'unrecognized_keys',
          keys: ['modelId'],
        }),
      ]),
    })
    expect(feedback).not.toContain(privateMarker)
    expect(feedback).not.toContain('privateMarker')
    expect(feedback).toContain('modelId')
    expect(feedback).not.toContain('"received"')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(nextUsageOrdinal).not.toHaveBeenCalled()
    expect(generateAndUpload).not.toHaveBeenCalled()
  })

  it('returns the full response-media reason without attaching media', async () => {
    const privateMarker = 'synthetic-private-media-marker'
    const request = readTestMurphDynamicToolRequest({
      id: 14,
      method: 'item/tool/call',
      params: {
        arguments: {
          media: { privateMarker },
        },
        namespace: 'murph',
        tool: 'attach_response_media',
      },
    })
    expect(request).toMatchObject({ kind: 'invalid-tool-arguments', errorCode: 'invalid_response_media_arguments' })

    const fetchImpl = vi.fn<typeof fetch>()
    const nextUsageOrdinal = vi.fn(() => 99)
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl,
      nextUsageOrdinal,
      progressDelivery: null,
      request: request!,
    })
    const feedback = result.rpcResult.contentItems[0]?.text ?? ''

    expect(result.rpcResult.success).toBe(false)
    expect(JSON.parse(feedback)).toMatchObject({
      error: 'invalid_response_media_arguments',
      validationIssues: [expect.objectContaining({
        code: 'invalid_type',
        expected: 'array',
        path: ['media'],
      })],
    })
    expect(feedback).not.toContain(privateMarker)
    expect(feedback).not.toContain('privateMarker')
    expect(feedback).not.toContain('"received"')
    expect(result.responseMediaPatch).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(nextUsageOrdinal).not.toHaveBeenCalled()
  })

  it('keeps the shared 1,000-character voice memo maximum strict', () => {
    const accepted = readTestMurphDynamicToolRequest({
      id: 12,
      method: 'item/tool/call',
      params: {
        arguments: {
          text: 'a'.repeat(ELEVENLABS_TTS_MAX_TEXT_LENGTH),
        },
        namespace: 'murph',
        tool: 'generate_voice_memo',
      },
    })
    const rejected = readTestMurphDynamicToolRequest({
      id: 13,
      method: 'item/tool/call',
      params: {
        arguments: {
          text: 'a'.repeat(ELEVENLABS_TTS_MAX_TEXT_LENGTH + 1),
        },
        namespace: 'murph',
        tool: 'generate_voice_memo',
      },
    })

    expect(accepted).toMatchObject({ kind: 'generate-voice-memo' })
    expect(rejected).toMatchObject({
      kind: 'invalid-tool-arguments', errorCode: 'invalid_generate_voice_memo_arguments',
    })
  })

  it('rejects voice memo generation when response media is already attached', async () => {
    const request = readTestMurphDynamicToolRequest({
      id: 12,
      method: 'item/tool/call',
      params: {
        arguments: {
          text: 'Send a short reminder.',
        },
        namespace: 'murph',
        tool: 'generate_voice_memo',
      },
    })
    const fetchImpl = vi.fn<typeof fetch>()
    const nextUsageOrdinal = vi.fn(() => 99)

    const result = await executeMurphDynamicToolRequest({
      currentResponseMedia: [
        {
          kind: 'image',
          url: 'https://assets.example.test/image.png',
          alt: null,
          source: null,
        },
      ],
      env: {},
      fetchImpl,
      nextUsageOrdinal,
      progressDelivery: null,
      request: request!,
    })

    expect(result.rpcResult).toEqual({
      success: false,
      contentItems: [
        {
          type: 'inputText',
          text: 'voice memo generation cannot be combined with other response media',
        },
      ],
    })
    expect(result.responseMediaPatch).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(nextUsageOrdinal).not.toHaveBeenCalled()
  })

  it('rejects image generation when a voice memo is already attached', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const nextUsageOrdinal = vi.fn(() => 99)

    const result = await executeMurphDynamicToolRequest({
      currentResponseMedia: [
        {
          kind: 'voice_memo',
          filename: 'memo.mp3',
          transcript: null,
          transport: {
            attachmentId: 'attachment_voice_1',
            kind: 'linq_attachment',
          },
        },
      ],
      env: {
        OPENAI_API_KEY: 'openai-test-key',
      },
      fetchImpl,
      nextUsageOrdinal,
      progressDelivery: null,
      request: {
        kind: 'generate-image',
        args: {
          alt: null,
          outputFormat: 'webp',
          prompt: 'A reminder card.',
          quality: 'medium',
          size: '1024x1024',
        },
      },
    })

    expect(result.rpcResult).toEqual({
      success: false,
      contentItems: [
        {
          type: 'inputText',
          text: 'image generation cannot be combined with a voice memo',
        },
      ],
    })
    expect(result.responseMediaPatch).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(nextUsageOrdinal).not.toHaveBeenCalled()
  })

  it('parses voice memo arguments and appends generated response media', async () => {
    const request = readTestMurphDynamicToolRequest({
      id: 13,
      method: 'item/tool/call',
      params: {
        arguments: {
          text: 'Send a short reminder.',
        },
        namespace: 'murph',
        tool: 'generate_voice_memo',
      },
    })

    expect(request).toMatchObject({
      args: {
        text: 'Send a short reminder.',
        userRequestedVoiceOptionId: null,
      },
      kind: 'generate-voice-memo',
    })

    const recordPhaseTiming = vi.fn()
    const generateAndUpload = vi.fn<
      LinqVoiceMemoRuntime['generateAndUpload']
    >(async (runtimeRequest) => {
      runtimeRequest.recordPhaseTiming?.({
        deliveryMode: 'synchronous',
        generationDurationMs: 21,
        mediaKind: 'voice_memo',
        outcome: 'succeeded',
        terminalPhase: 'upload',
        uploadDurationMs: 13,
      })
      return {
        attachmentId: 'attachment_dynamic_1',
        filename: 'dynamic-voice-memo.mp3',
        ok: true,
      }
    })
    const fetchImpl = vi.fn<typeof fetch>()
    const nextUsageOrdinal = vi.fn(() => 99)
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl,
      nextUsageOrdinal,
      progressDelivery: null,
      request: request!,
      voiceMemoPhaseTimingRecorder: recordPhaseTiming,
      voiceMemoRuntime: createLinqRuntime(generateAndUpload),
    })

    expect(generateAndUpload).toHaveBeenCalledTimes(1)
    expect(recordPhaseTiming).toHaveBeenCalledWith({
      deliveryMode: 'synchronous',
      generationDurationMs: 21,
      mediaKind: 'voice_memo',
      outcome: 'succeeded',
      terminalPhase: 'upload',
      uploadDurationMs: 13,
    })
    expect(nextUsageOrdinal).not.toHaveBeenCalled()
    expect(result.rpcResult).toEqual({
      success: true,
      contentItems: [
        {
          type: 'inputText',
          text: 'generated voice memo attached to the final response',
        },
      ],
    })
    expect(result.responseMediaPatch).toMatchObject({
      media: [
        {
          filename: 'dynamic-voice-memo.mp3',
          kind: 'voice_memo',
          transport: {
            attachmentId: 'attachment_dynamic_1',
            kind: 'linq_attachment',
          },
        },
      ],
      op: 'append',
    })
    expect(result.usageDraft).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('murph.generate_song dynamic tool execution', () => {
  it('preserves the requested duration for ordinary song generation', async () => {
    const generateAndUpload = vi.fn<
      LinqVoiceMemoRuntime['generateAndUpload']
    >(async () => ({
      attachmentId: 'attachment_song_policy',
      filename: 'synthetic-song.mp3',
      ok: true,
    }))

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: vi.fn<typeof fetch>(),
      nextUsageOrdinal: vi.fn(() => 99),
      progressDelivery: null,
      request: {
        args: {
          durationSeconds: 30,
          instrumental: false,
          prompt: 'A bright, original group theme.',
        },
        kind: 'generate-song',
      },
      voiceMemoRuntime: createLinqRuntime(generateAndUpload),
    })

    expect(generateAndUpload).toHaveBeenCalledTimes(1)
    expect(generateAndUpload.mock.calls[0]?.[0]?.generation).toMatchObject({
      durationMs: 30_000,
      kind: 'elevenlabs_music',
    })
    expect(result.rpcResult.success).toBe(true)
  })
})
