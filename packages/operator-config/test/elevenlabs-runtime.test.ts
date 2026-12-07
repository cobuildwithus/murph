import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { afterEach, expect, test, vi } from 'vitest'

import {
  ELEVENLABS_AUDIO_MAX_BYTES,
  ELEVENLABS_MUSIC_MODEL_ID,
  ELEVENLABS_MUSIC_OUTPUT_FORMAT,
  ELEVENLABS_TTS_MAX_TEXT_LENGTH,
  ELEVENLABS_TTS_TIMEOUT_MS,
  generateElevenLabsMusic,
  generateElevenLabsSpeech,
  resolveElevenLabsApiKey,
  resolveElevenLabsModelId,
  resolveElevenLabsVoiceId,
} from '../src/elevenlabs-runtime.ts'
import { VaultCliError } from '../src/vault-cli-errors.ts'
import { inspectMp3Frames } from '../src/generated-audio.ts'

const speechAudio = new Uint8Array(readFileSync(new URL('../../../fixtures/generated-audio/speech.mp3', import.meta.url)))
const musicAudio = syntheticMusic(12_000)

function syntheticMusic(durationMs: number) {
  const fixture = readFileSync(new URL('../../../fixtures/generated-audio/recap-synthetic-20s.mp3', import.meta.url))
  const stream = inspectMp3Frames(fixture)
  const frames = stream.frames.slice(1).map((frame, i) => fixture.subarray(frame.byteOffset, stream.frames[i + 2]?.byteOffset ?? stream.endOffset))
  return new Uint8Array(Buffer.concat(Array.from({ length: Math.round(durationMs / stream.frames[1]!.timeMs) }, (_, i) => frames[i % frames.length]!)))
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

test.each(['eleven_multilingual_v2', 'eleven_v3', 'eleven_v4'])(
  'elevenlabs runtime sends %s to its supported speech endpoint and returns MP3 bytes', async (modelId) => {
  const audioBytes = speechAudio
  const fetchImplementation = vi.fn(async (url: string, init) => {
    assert.equal(
      url,
      modelId === 'eleven_v4'
        ? 'https://api.elevenlabs.io/v1/text-to-dialogue?output_format=mp3_44100_128'
        : 'https://api.elevenlabs.io/v1/text-to-speech/voice_123?output_format=mp3_44100_128',
    )
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'error')
    const headers = new Headers(init.headers)
    assert.equal(headers.get('accept'), 'audio/mpeg')
    assert.equal(headers.get('content-type'), 'application/json')
    assert.equal(headers.get('xi-api-key'), 'elevenlabs-key')
    assert.deepEqual(JSON.parse(String(init.body)), modelId === 'eleven_v4' ? {
      inputs: [{ text: 'Short memo.', voice_id: 'voice_123' }],
      model_id: modelId,
    } : { model_id: modelId, text: 'Short memo.' })
    return new Response(audioBytes, {
      headers: {
        'content-type': 'audio/mpeg',
      },
      status: 200,
    })
  })

  await expect(
    generateElevenLabsSpeech({
      apiKey: ' elevenlabs-key ',
      fetchImplementation,
      modelId: ` ${modelId} `,
      text: ' Short memo. ',
      voiceId: ' voice_123 ',
    }),
  ).resolves.toEqual({
    bytes: audioBytes,
    contentType: 'audio/mpeg',
    filenameExtension: 'mp3',
  })
  expect(fetchImplementation).toHaveBeenCalledOnce()
})

test.each(['music_v2', 'music_v2_5'] as const)('elevenlabs runtime sends %s through the SDK with the exact request shape', async modelId => {
  const audioBytes = musicAudio
  const fetchImplementation = vi.fn(async (url: string, init) => {
    assert.equal(
      url,
      'https://api.elevenlabs.io/v1/music?output_format=mp3_48000_192',
    )
    assert.equal(init.method, 'POST')
    const headers = new Headers(init.headers)
    assert.equal(headers.get('accept'), 'audio/mpeg')
    assert.equal(headers.get('content-type'), 'application/json')
    assert.equal(headers.get('xi-api-key'), 'elevenlabs-key')
    assert.deepEqual(JSON.parse(String(init.body)), {
      force_instrumental: true,
      model_id: modelId,
      music_length_ms: 12_000,
      prompt: 'Warm instrumental transition.',
    })
    return new Response(audioBytes, { status: 200 })
  })

  await expect(
    generateElevenLabsMusic({
      apiKey: 'elevenlabs-key',
      durationMs: 12_000,
      fetchImplementation,
      forceInstrumental: true,
      modelId,
      outputFormat: ELEVENLABS_MUSIC_OUTPUT_FORMAT,
      prompt: 'Warm instrumental transition.',
    }),
  ).resolves.toEqual({
    bytes: audioBytes,
    contentType: 'audio/mpeg',
    filenameExtension: 'mp3',
  })
  expect(fetchImplementation).toHaveBeenCalledOnce()
})

const lyricMusicInput = { apiKey: 'synthetic-key', durationMs: 25_000, forceInstrumental: false,
  modelId: ELEVENLABS_MUSIC_MODEL_ID, outputFormat: ELEVENLABS_MUSIC_OUTPUT_FORMAT,
  prompt: 'Playful piano', chunks: [{ text: '[Intro]', durationMs: 5000, positiveStyles: ['Playful piano', 'instrumental'], negativeStyles: ['vocals'], contextAdherence: 'high' as const },
    { text: '[Chorus]\nLeo goes\nAva stays', durationMs: 20_000, positiveStyles: ['Playful piano'], negativeStyles: ['instrumental intro'], contextAdherence: 'high' as const }] }
const scoreAudio = syntheticMusic(lyricMusicInput.durationMs)
const providerWords = [{ word: 'Leo', start_ms: 5100, end_ms: 5300 }, { word: 'goes', start_ms: 5400, end_ms: 5600 },
  { word: 'Ava', start_ms: 5900, end_ms: 6100 }, { word: 'stays', start_ms: 6200, end_ms: 6400 }]
function detailedResponse(words: unknown = providerWords, audio: Uint8Array = scoreAudio): Response {
  const boundary = 'synthetic-music-boundary'
  return new Response(Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ words_timestamps: words })}\r\n--${boundary}\r\nContent-Type: audio/mpeg\r\nContent-Disposition: attachment; filename="song.mp3"\r\n\r\n`),
    audio, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]), { headers: { 'content-type': `multipart/mixed; boundary=${boundary}` } })
}

test.each(['music_v2', 'music_v2_5'] as const)('explicit lyrics preserve %s and split SDK multipart audio and timestamps', async modelId => {
  const fetchImplementation = vi.fn(async (url: string, init) => {
    expect(url).toBe('https://api.elevenlabs.io/v1/music/detailed?output_format=mp3_48000_192')
    expect(new Headers(init.headers).get('accept')).toBe('multipart/mixed')
    expect(JSON.parse(init.body)).toEqual({ model_id: modelId, with_timestamps: true,
      composition_plan: { chunks: lyricMusicInput.chunks.map(chunk => ({ text: chunk.text, duration_ms: chunk.durationMs, positive_styles: chunk.positiveStyles, negative_styles: chunk.negativeStyles, context_adherence: chunk.contextAdherence })) } })
    return detailedResponse()
  })
  expect(await generateElevenLabsMusic({ ...lyricMusicInput, modelId, fetchImplementation })).toEqual({
    bytes: scoreAudio, contentType: 'audio/mpeg', filenameExtension: 'mp3',
    wordsTimestamps: providerWords.map(word => ({ word: word.word, startMs: word.start_ms, endMs: word.end_ms })),
  })
  expect(fetchImplementation).toHaveBeenCalledTimes(1)
})

test('ignores provider direction words with empty or reversed intervals before validating stored timings', async () => {
  const result = await generateElevenLabsMusic({ ...lyricMusicInput, fetchImplementation: async () => detailedResponse([
    { word: 'direction', start_ms: 0, end_ms: 0 }, { word: 'pickup', start_ms: 50, end_ms: 10 }, ...providerWords,
  ]) })
  expect(result.wordsTimestamps).toEqual(providerWords.map(word => ({ word: word.word, startMs: word.start_ms, endMs: word.end_ms })))
})

test.each(['music_v1', 'unknown-model'] as const)('unsupported music model %s fails before fetching', async modelId => {
  const fetchImplementation = vi.fn()
  await expect(generateElevenLabsMusic({ ...lyricMusicInput, fetchImplementation,
    // @ts-expect-error Exercise the runtime boundary with an unsupported model.
    modelId,
  })).rejects.toMatchObject({ code: 'ELEVENLABS_INVALID_INPUT' })
  expect(fetchImplementation).not.toHaveBeenCalled()
})

test.each([null, [], [{ word: 'Leo', start_ms: 200, end_ms: 100 }]])(
  'explicit lyric songs reject missing or unusable timing metadata: %j', async words => {
    const fetchImplementation = vi.fn(async () => detailedResponse(words))
    await expect(generateElevenLabsMusic({ ...lyricMusicInput, fetchImplementation })).rejects.toMatchObject({
      code: 'ELEVENLABS_INVALID_AUDIO', context: { failureStage: 'response_body', retryable: false },
    })
    expect(fetchImplementation).toHaveBeenCalledTimes(1)
  })

test('detailed songs reject malformed multipart and unplayable MP3 without retries', async () => {
  for (const response of [new Response('invalid multipart'), detailedResponse(providerWords, new Uint8Array([1, 2, 3]))]) {
    const fetchImplementation = vi.fn(async () => response)
    await expect(generateElevenLabsMusic({ ...lyricMusicInput, fetchImplementation })).rejects.toMatchObject({ code: 'ELEVENLABS_INVALID_AUDIO' })
    expect(fetchImplementation).toHaveBeenCalledTimes(1)
  }
})

test.each([undefined, '1', String(ELEVENLABS_AUDIO_MAX_BYTES + 1)])('detailed response bounds precede SDK multipart parsing (length=%s)', async length => {
  let canceled = false, first = true
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(first ? new Uint8Array(ELEVENLABS_AUDIO_MAX_BYTES) : new Uint8Array([1]))
      first = false
    }, cancel() { canceled = true },
  })
  const fetchImplementation = vi.fn(async () => new Response(body, { headers: {
    'content-type': 'multipart/mixed; boundary=synthetic', ...(length ? { 'content-length': length } : {}),
  } }))
  await expect(generateElevenLabsMusic({ ...lyricMusicInput, fetchImplementation })).rejects.toMatchObject({
    code: 'ELEVENLABS_API_REQUEST_FAILED', context: { failureStage: 'response_body', maxResponseBytes: ELEVENLABS_AUDIO_MAX_BYTES, retryable: false },
  })
  expect(canceled).toBe(true)
  expect(fetchImplementation).toHaveBeenCalledTimes(1)
})

test('detailed SDK wrapping preserves bounded HTTP diagnostics', async () => {
  const fetchImplementation = vi.fn(async () => Response.json({ detail: { code: 'synthetic_rejection', message: 'Invalid composition.' } }, { status: 422 }))
  await expect(generateElevenLabsMusic({ ...lyricMusicInput, fetchImplementation })).rejects.toMatchObject({
    code: 'ELEVENLABS_API_REQUEST_FAILED', context: { failureStage: 'http', status: 422, providerErrorCode: 'synthetic_rejection', retryable: false },
  })
  expect(fetchImplementation).toHaveBeenCalledTimes(1)
})

test('music generation maps MURPH_MUSIC_SUBSCRIPTION_REQUIRED 403 to a non-retryable subscription error', async () => {
  const fetchImplementation = vi.fn(async () => Response.json({
    detail: {
      code: 'MURPH_MUSIC_SUBSCRIPTION_REQUIRED',
      message: 'Untrusted upstream prose that must not be echoed.',
      status: 'subscription_required',
    },
  }, { status: 403 }))
  await expect(generateElevenLabsMusic({
    apiKey: 'elevenlabs-key',
    durationMs: 30_000,
    fetchImplementation,
    forceInstrumental: false,
    modelId: 'music_v2_5',
    outputFormat: 'mp3_48000_192',
    prompt: 'Upbeat original walk song',
  })).rejects.toMatchObject({
    code: 'ELEVENLABS_MUSIC_SUBSCRIPTION_REQUIRED',
    context: {
      failureStage: 'http',
      providerErrorCode: 'MURPH_MUSIC_SUBSCRIPTION_REQUIRED',
      providerErrorMessage: expect.stringContaining('Starter text chat still works'),
      retryable: false,
      status: 403,
    },
    message: expect.stringContaining('https://www.withmurph.ai/settings#subscription'),
  })
  expect(fetchImplementation).toHaveBeenCalledTimes(1)
})

test.each([
  ['empty', new Uint8Array()],
  ['ID3 metadata only', speechAudio.subarray(0, 45)],
  ['ID3 and Xing metadata only', speechAudio.subarray(0, 462)],
  ['incomplete first frame', speechAudio.subarray(0, 100)],
  ['MP3 header only', new Uint8Array([0xff, 0xfb, 0x90, 0x64])],
  ['non-audio response', new TextEncoder().encode('{"error":"synthetic failure"}')],
] as const)('elevenlabs runtime rejects %s audio without transport retries', async (_label, bytes) => {
  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation: async () =>
        new Response(bytes, {
          headers: {
            'content-type': 'audio/mpeg',
          },
          status: 200,
        }),
      modelId: 'eleven_multilingual_v2',
      text: 'Short memo.',
      voiceId: 'voice_123',
    }),
  ).rejects.toMatchObject({
    code: 'ELEVENLABS_INVALID_AUDIO',
    context: { failureStage: 'response_body', retryable: false },
  })
})

test('elevenlabs runtime rejects and cancels audio with an oversized declared length', async () => {
  let canceled = false
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true
    },
  })

  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation: async () =>
        new Response(body, {
          headers: {
            'content-length': String(ELEVENLABS_AUDIO_MAX_BYTES + 1),
            'content-type': 'audio/mpeg',
          },
          status: 200,
        }),
      modelId: 'eleven_multilingual_v2',
      text: 'Short memo.',
      voiceId: 'voice_123',
    }),
  ).rejects.toSatisfy((error: unknown) =>
    error instanceof VaultCliError &&
    error.context?.failureStage === 'response_body' &&
    error.context?.maxResponseBytes === ELEVENLABS_AUDIO_MAX_BYTES &&
    error.context?.retryable === false
  )
  assert.equal(canceled, true)
})

test('elevenlabs runtime caps and cancels streamed audio without a declared length', async () => {
  let canceled = false
  let emittedFirstChunk = false
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true
    },
    pull(controller) {
      if (!emittedFirstChunk) {
        emittedFirstChunk = true
        controller.enqueue(new Uint8Array(ELEVENLABS_AUDIO_MAX_BYTES))
        return
      }
      controller.enqueue(new Uint8Array([1]))
    },
  })

  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation: async () =>
        new Response(body, {
          headers: { 'content-type': 'audio/mpeg' },
          status: 200,
        }),
      modelId: 'eleven_multilingual_v2',
      text: 'Short memo.',
      voiceId: 'voice_123',
    }),
  ).rejects.toSatisfy((error: unknown) =>
    error instanceof VaultCliError &&
    error.context?.failureStage === 'response_body'
  )
  assert.equal(canceled, true)
})

test('elevenlabs runtime resolves env defaults and keeps HTTP failures secret-safe', async () => {
  expect(resolveElevenLabsApiKey({
    ELEVENLABS_API_KEY: ' key ',
  })).toBe('key')
  expect(resolveElevenLabsVoiceId({
    MURPH_ELEVENLABS_VOICE_ID: ' voice ',
  })).toBe('voice')
  expect(resolveElevenLabsModelId({})).toBe('eleven_v4')
  expect(resolveElevenLabsModelId({ MURPH_ELEVENLABS_MODEL_ID: ' eleven_multilingual_v2 ' }))
    .toBe('eleven_multilingual_v2')
  expect(resolveElevenLabsModelId({ MURPH_ELEVENLABS_MODEL_ID: ' ' })).toBe('eleven_v4')

  const fetchImplementation = vi.fn(async () =>
    new Response('provider said private text failed', { status: 429 }))

  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation,
      modelId: 'eleven_multilingual_v2',
      text: 'Private memo text.',
      voiceId: 'voice_123',
    }),
  ).rejects.toSatisfy((error: unknown) =>
    error instanceof VaultCliError &&
    error.code === 'ELEVENLABS_API_REQUEST_FAILED' &&
    error.context?.failureStage === 'http' &&
    error.context?.provider === 'elevenlabs' &&
    error.context?.responseBodyTextLength === 'provider said private text failed'.length &&
    error.context?.retryable === true &&
    !JSON.stringify(error.context).includes('Private memo text') &&
    !JSON.stringify(error.context).includes('elevenlabs-key')
  )
  expect(fetchImplementation).toHaveBeenCalledOnce()
})

test('elevenlabs runtime forwards echoed provider text but never the credential', async () => {
  // Deliberate narrowing of the secret-safe rule above: the provider's own
  // message is forwarded so the assistant can debug a rejection, which means
  // text the provider echoes back from the request can reach the error context
  // and the runtime log. The credential must still never appear, and the
  // forwarded message stays length-capped.
  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation: async () =>
        new Response(
          JSON.stringify({
            detail: {
              code: 'invalid_content',
              message: 'Text rejected: Private memo text.',
            },
          }),
          { status: 400 },
        ),
      modelId: 'eleven_v3',
      text: 'Private memo text.',
      voiceId: 'voice_123',
    }),
  ).rejects.toSatisfy((error: unknown) =>
    error instanceof VaultCliError &&
    error.context?.providerErrorCode === 'invalid_content' &&
    error.context?.providerErrorMessage ===
      'Text rejected: Private memo text.' &&
    !JSON.stringify(error.context).includes('elevenlabs-key')
  )
})

test('elevenlabs runtime does not wrap a caller abort', async () => {
  const controller = new AbortController()
  const fetchImplementation = vi.fn(async (_url: string, init) => {
    if (init.signal?.aborted) {
      throw init.signal.reason
    }
    return await new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(init.signal?.reason)
      }, { once: true })
    })
  })

  const generation = generateElevenLabsSpeech({
    apiKey: 'elevenlabs-key',
    fetchImplementation,
    modelId: 'eleven_multilingual_v2',
    signal: controller.signal,
    text: 'Short memo.',
    voiceId: 'voice_123',
  })
  controller.abort()

  await expect(generation).rejects.toSatisfy((error: unknown) =>
    error instanceof Error &&
    error.name === 'AbortError' &&
    !(error instanceof VaultCliError)
  )
  expect(fetchImplementation).toHaveBeenCalledOnce()
})

test('elevenlabs runtime keeps timeout active while consuming the response body', async () => {
  vi.useFakeTimers()
  const fetchImplementation = vi.fn(async (_url: string, init) => ({
    arrayBuffer: () =>
      new Promise<ArrayBuffer>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const error = new Error('body read aborted')
          error.name = 'AbortError'
          reject(error)
        })
      }),
    ok: true,
    status: 200,
    text: async () => '',
  }))

  const result = expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation,
      modelId: 'eleven_multilingual_v2',
      text: 'Short memo.',
      voiceId: 'voice_123',
    }),
  ).rejects.toSatisfy((error: unknown) =>
    error instanceof VaultCliError &&
    error.code === 'ELEVENLABS_API_REQUEST_FAILED' &&
    error.context?.failureStage === 'transport' &&
    error.context?.timedOut === true
  )

  await vi.advanceTimersByTimeAsync(ELEVENLABS_TTS_TIMEOUT_MS)
  await result
})

test('elevenlabs speech timeout leaves headroom over the longest accepted memo', () => {
  // eleven_v3 synthesizes at roughly 25ms per character (measured 2026-07-25).
  // The pairing these constants replaced accepted 4000 characters against a 30s
  // timeout, so long memos could not physically succeed. Keep the timeout at no
  // less than double the longest accepted memo's expected synthesis time.
  const expectedSynthesisMs = ELEVENLABS_TTS_MAX_TEXT_LENGTH * 25
  assert.ok(
    ELEVENLABS_TTS_TIMEOUT_MS >= expectedSynthesisMs * 2,
    `timeout ${ELEVENLABS_TTS_TIMEOUT_MS}ms must cover ${expectedSynthesisMs}ms of synthesis with headroom`,
  )
})

test('elevenlabs runtime rejects speech text it cannot synthesize before the timeout', async () => {
  const fetchImplementation = vi.fn()

  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation,
      modelId: 'eleven_v3',
      text: 'a'.repeat(ELEVENLABS_TTS_MAX_TEXT_LENGTH + 1),
      voiceId: 'voice_123',
    }),
  ).rejects.toSatisfy((error: unknown) =>
    error instanceof VaultCliError &&
    error.code === 'ELEVENLABS_INVALID_INPUT'
  )
  assert.equal(fetchImplementation.mock.calls.length, 0)
})

test('elevenlabs runtime keeps the provider error code, request id, and message', async () => {
  const fetchImplementation = vi.fn(async () => ({
    arrayBuffer: async () => new ArrayBuffer(0),
    ok: false,
    status: 404,
    text: async () =>
      JSON.stringify({
        detail: {
          code: 'voice_not_found',
          message: "A voice with voice_id 'voice_probe' was not found.",
          request_id: 'c080176137ecfe',
          status: 'voice_not_found',
          type: 'not_found',
        },
      }),
  }))

  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation,
      modelId: 'eleven_v3',
      text: 'Short memo.',
      voiceId: 'voice_probe',
    }),
  ).rejects.toSatisfy((error: unknown) =>
    error instanceof VaultCliError &&
    error.context?.providerErrorCode === 'voice_not_found' &&
    error.context?.providerRequestId === 'c080176137ecfe' &&
    error.context?.providerErrorMessage ===
      "A voice with voice_id 'voice_probe' was not found."
  )
})

test('elevenlabs runtime caps an oversized provider error message', async () => {
  const fetchImplementation = vi.fn(async () => ({
    arrayBuffer: async () => new ArrayBuffer(0),
    ok: false,
    status: 400,
    text: async () =>
      JSON.stringify({ detail: { message: 'x'.repeat(5_000) } }),
  }))

  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation,
      modelId: 'eleven_v3',
      text: 'Short memo.',
      voiceId: 'voice_probe',
    }),
  ).rejects.toSatisfy((error: unknown) => {
    if (!(error instanceof VaultCliError)) {
      return false
    }
    const message = error.context?.providerErrorMessage
    // Echoed provider text must never reach an assistant context unbounded.
    return typeof message === 'string' && message.length === 301 &&
      message.endsWith('…')
  })
})

test('elevenlabs runtime keeps HTTP classification when the error body cannot be read', async () => {
  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation: async () => ({
        arrayBuffer: async () => new ArrayBuffer(0),
        ok: false,
        status: 503,
        text: async () => {
          throw new Error('body unavailable')
        },
      }),
      modelId: 'eleven_v3',
      text: 'Short memo.',
      voiceId: 'voice_probe',
    }),
  ).rejects.toSatisfy((error: unknown) =>
    error instanceof VaultCliError &&
    error.context?.failureStage === 'http' &&
    error.context?.responseBodyTextLength === null &&
    error.context?.status === 503
  )
})

test('elevenlabs runtime cancels oversized error bodies and keeps HTTP classification', async () => {
  let canceled = false
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true
    },
  })

  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation: async () =>
        new Response(body, {
          headers: { 'content-length': '999999' },
          status: 413,
        }),
      modelId: 'eleven_v3',
      text: 'Short memo.',
      voiceId: 'voice_probe',
    }),
  ).rejects.toSatisfy((error: unknown) =>
    error instanceof VaultCliError &&
    error.context?.failureStage === 'http' &&
    error.context?.responseBodyTextLength === null &&
    error.context?.status === 413
  )
  assert.equal(canceled, true)
})

test('elevenlabs runtime tolerates a non-JSON error body', async () => {
  const fetchImplementation = vi.fn(async () => ({
    arrayBuffer: async () => new ArrayBuffer(0),
    ok: false,
    status: 502,
    text: async () => '<html>bad gateway</html>',
  }))

  await expect(
    generateElevenLabsSpeech({
      apiKey: 'elevenlabs-key',
      fetchImplementation,
      modelId: 'eleven_v3',
      text: 'Short memo.',
      voiceId: 'voice_probe',
    }),
  ).rejects.toSatisfy((error: unknown) =>
    error instanceof VaultCliError &&
    error.context?.providerErrorCode === null &&
    error.context?.providerErrorMessage === null &&
    error.context?.responseBodyTextLength === 24
  )
})
