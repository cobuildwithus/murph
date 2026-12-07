import { createHash } from 'node:crypto'
import { isIP } from 'node:net'

import LinqAPIV3, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from '@linqapp/sdk'
import {
  containsHttpUrlText,
  splitTrailingHttpsLink,
} from '@murphai/contracts'
import type {
  AttachmentCreateParams,
  CapabilityCheckIMessageParams,
  ChatCreateParams,
  ChatCreateResponse,
  ChatSendVoicememoParams,
  ChatSendVoicememoResponse,
  MediaPart,
  MessageContent,
  PhoneNumberListResponse,
  SupportedContentType,
  TextPart,
  WebhookEventType,
  WebhookSubscriptionCreateParams,
  WebhookSubscriptionCreateResponse,
} from '@linqapp/sdk/resources'
import type {
  MessageSendParams,
  MessageSendResponse,
} from '@linqapp/sdk/resources/chats'
import type {
  MessageAddReactionParams,
  MessageAddReactionResponse,
} from '@linqapp/sdk/resources/messages'
import {
  createTimeoutAbortController,
  waitForRetryDelay,
  type ResponseHeadersLike,
} from './http-retry.js'
import {
  readJsonErrorResponse,
  requestJsonWithRetry,
} from './http-json-retry.js'
import {
  errorMessage,
  normalizeNullableString,
} from './text/shared.js'
import { normalizeAssistantResponseMediaUrl } from './assistant-delivery-contracts.js'
import {
  renderMarkdownMessageText,
  sanitizeUserFacingMessageLinks,
} from './message-formatting.js'
import { VaultCliError } from './vault-cli-errors.js'
import {
  createAssistantDeliveryBlockedError,
} from './assistant/delivery-failure.js'
import {
  buildLinqIMessageAppFallbackText,
  buildLinqIMessageAppCardUrl,
  buildLinqIMessageAppLayout,
  readSleepSummaryNote,
  type AssistantResponseCard,
  type LinqIMessageAppLayout,
} from './assistant-response-cards.js'
import type {
  AssistantMessageReaction,
  AssistantProviderMessageEffect,
} from './assistant-cli-contracts.js'

import { MURPH_NATIVE_SLEEP_CARD_ENABLED_ENV } from './hosted-assistant-config-constants.js'

const DEFAULT_LINQ_API_BASE_URL = 'https://api.linqapp.com/api/partner/v3'
const LINQ_HTTP_TIMEOUT_MS = 30_000
const LINQ_IMESSAGE_CAPABILITY_TIMEOUT_MS = 2_500
const LINQ_HTTP_MAX_ATTEMPTS = 3
const LINQ_HTTP_RETRY_DELAYS_MS = Object.freeze([1_000, 3_000])
const LINQ_SDK_BASE_URL = 'https://linq-sdk.invalid'
const LINQ_SDK_RESPONSE_MAX_BYTES = 256 * 1024
const LINQ_CHAT_NOT_FOUND_CODES = new Set(['CHAT_NOT_FOUND', 'chat_not_found'])
const LINQ_CHAT_NOT_FOUND_MESSAGES = new Set(['Chat not found'])
const LINQ_MAX_MESSAGE_PARTS = 100
const LINQ_MAX_MEDIA_PARTS = 40
const LINQ_MAX_TEXT_PART_LENGTH = 10_000
const LINQ_SUPPORTED_ATTACHMENT_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/tiff',
  'image/bmp',
  'image/svg+xml',
  'image/webp',
  'image/x-icon',
  'video/mp4',
  'video/quicktime',
  'video/mpeg',
  'video/mpeg2',
  'video/x-m4v',
  'video/x-msvideo',
  'video/3gpp',
  'audio/mpeg',
  'audio/mp3',
  'audio/x-m4a',
  'audio/mp4',
  'audio/x-caf',
  'audio/x-wav',
  'audio/x-aiff',
  'audio/aiff',
  'audio/aac',
  'audio/midi',
  'audio/amr',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/vcard',
  'text/rtf',
  'text/csv',
  'text/html',
  'text/calendar',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/x-iwork-pages-sffpages',
  'application/x-iwork-numbers-sffnumbers',
  'application/x-iwork-keynote-sffkey',
  'application/epub+zip',
  'text/xml',
  'application/json',
  'application/zip',
  'application/x-gzip',
] as const satisfies readonly SupportedContentType[]
const LINQ_SUPPORTED_ATTACHMENT_CONTENT_TYPE_SET: ReadonlySet<string> =
  new Set(LINQ_SUPPORTED_ATTACHMENT_CONTENT_TYPES)
const LINQ_WEBHOOK_EVENT_TYPES = [
  'message.sent',
  'message.received',
  'message.read',
  'message.delivered',
  'message.failed',
  'message.edited',
  'reaction.added',
  'reaction.removed',
  'poll.vote.added',
  'poll.vote.removed',
  'participant.added',
  'participant.removed',
  'chat.created',
  'chat.group_name_updated',
  'chat.group_icon_updated',
  'chat.group_name_update_failed',
  'chat.group_icon_update_failed',
  'chat.typing_indicator.started',
  'chat.typing_indicator.stopped',
  'phone_number.status_updated',
  'call.initiated',
  'call.ringing',
  'call.answered',
  'call.ended',
  'call.failed',
  'call.declined',
  'call.no_answer',
  'location.sharing.started',
  'location.sharing.stopped',
] as const satisfies readonly WebhookEventType[]
const LINQ_WEBHOOK_EVENT_TYPE_SET: ReadonlySet<string> =
  new Set(LINQ_WEBHOOK_EVENT_TYPES)
const LINQ_SAFE_RESPONSE_BODY_KEYS = new Set([
  'code',
  'detail',
  'details',
  'error',
  'errors',
  'message',
  'request_id',
  'status',
  'statusCode',
  'trace_id',
  'type',
])

type LinqOperation =
  | 'create_attachment_upload'
  | 'create_chat'
  | 'check_imessage_capability'
  | 'create_webhook_subscription'
  | 'delete_message'
  | 'list_phone_numbers'
  | 'mark_read'
  | 'send_imessage_app_card'
  | 'send_message'
  | 'send_voice_memo'
  | 'set_message_reaction'
  | 'typing_start'
  | 'typing_stop'

type LinqFailureKind = 'chat_not_found'

type LinqJsonRequestBody =
  | CapabilityCheckIMessageParams
  | AttachmentCreateParams
  | ChatCreateParams
  | ChatSendVoicememoParams
  | MessageAddReactionParams
  | MessageSendParams
  | WebhookSubscriptionCreateParams

type LinqSafeRequestDetails = {
  failureStage?: 'configuration' | 'http' | 'transport'
  hasIdempotencyKey?: boolean
  hasReplyToMessageId?: boolean
  linqFailureKind?: LinqFailureKind
  method?: LinqHttpMethod
  operation: LinqOperation
  path?: string
  phoneNumberCount?: number
  provider: 'linq'
  recipientCount?: number
  requestAttachmentBytes?: number
  requestAttachmentContentType?: string
  requestAttachmentHeaderCount?: number
  requestBodyShape?: string
  requestAttachmentMediaPartCount?: number
  requestMediaPartCount?: number
  requestMessageLength?: number
  requestMessagePartCount?: number
  requestPublicUrlMediaPartCount?: number
  requestPublicUrlMediaFormatSummary?: string
  requestTextPartCount?: number
  providerErrorCode?: string
  providerErrorFieldHints?: string
  providerErrorReasonHints?: string
  providerErrorMediaTypeHints?: string
  providerErrorMessageLength?: number
  providerRequestId?: string
  responseBodyKeyCount?: number
  responseBodyKind?: string
  responseBodyKeySummary?: string
  responseBodyKeys?: string[]
  responseBodySha256?: string
  responseBodyStringFieldSummary?: string
  responseBodyStringFields?: string[]
  responseBodyStringFieldCount?: number
  responseBodyTextLength?: number
  retryable?: boolean
  status?: number
  subscribedEventCount?: number
  transportErrorCauseCount?: number
  transportErrorName?: string
  transportErrorPresent?: boolean
  transportErrorTextLength?: number
  timedOut?: boolean
  timeoutMs?: number
}

export interface LinqFetchResponse {
  arrayBuffer(): Promise<ArrayBuffer>
  body?: ReadableStream<Uint8Array> | null
  headers?: ResponseHeadersLike | null
  json(): Promise<unknown>
  ok: boolean
  status: number
  statusText?: string
  text(): Promise<string>
}

export type LinqFetch = (
  input: string,
  init: {
    body?: string | Blob
    headers?: Record<string, string>
    method: string
    redirect?: RequestRedirect
    signal?: AbortSignal
  },
) => Promise<LinqFetchResponse>

export interface ProbeLinqApiResult {
  ok: boolean
  phoneNumbers: string[]
}

export interface CreateLinqChatResult {
  chatId: string | null
  messageId: string | null
  providerMessageEffects?: AssistantProviderMessageEffect[]
  providerMessageIds?: string[]
}

export type LinqMessageSendResponse = MessageSendResponse & {
  providerMessageEffects?: AssistantProviderMessageEffect[]
  providerMessageIds?: string[]
}

export interface CreateLinqWebhookSubscriptionResult {
  createdAt: string | null
  id: string | null
  isActive: boolean | null
  phoneNumbers: string[]
  signingSecret: string | null
  subscribedEvents: string[]
  targetUrl: string | null
  updatedAt: string | null
}

export interface CreateLinqAttachmentUploadResult {
  attachmentId: string
  downloadUrl: string | null
  expiresAt: string
  requiredHeaders: Record<string, string>
  uploadUrl: string
}

export interface SendLinqVoiceMemoResult {
  providerMessageId: string | null
  providerThreadId: string | null
  target: string
  voiceMemoAttachmentId: string | null
  voiceMemoDurationMs: number | null
  voiceMemoUrl: string | null
}

export interface LinqMessageReactionDelivery {
  reaction: AssistantMessageReaction
  targetMessageId: string
}

export function resolveLinqApiToken(env: NodeJS.ProcessEnv): string | null {
  return normalizeNullableString(env.LINQ_API_TOKEN)
}

export function resolveLinqApiBaseUrl(env: NodeJS.ProcessEnv): string | null {
  return normalizeNullableString(env.LINQ_API_BASE_URL)
}

export function resolveLinqWebhookSecret(env: NodeJS.ProcessEnv): string | null {
  return normalizeNullableString(env.LINQ_WEBHOOK_SECRET)
}

export type LinqMessageMediaInput =
  | {
      attachmentId: string
    }
  | {
      url: string
    }

export async function probeLinqApi(
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<ProbeLinqApiResult> {
  const env = dependencies.env ?? process.env
  const response = await requestLinqSdk<PhoneNumberListResponse>({
    details: {
      operation: 'list_phone_numbers',
      provider: 'linq',
    },
    env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'GET',
    path: '/phone_numbers',
    request: (client, signal) => client.phoneNumbers.list({ signal }),
    signal: dependencies.signal,
  })

  return {
    ok: true,
    phoneNumbers: (response.phone_numbers ?? [])
      .map((entry) => normalizeNullableString(entry.phone_number ?? null))
      .filter((value): value is string => value !== null),
  }
}

export function isLinqChatNotFoundSendMessageError(
  error: unknown,
): error is VaultCliError {
  return error instanceof VaultCliError
    && error.code === 'LINQ_API_REQUEST_FAILED'
    && error.context?.provider === 'linq'
    && error.context?.operation === 'send_message'
    && error.context?.method === 'POST'
    && error.context?.path === '/chats/[chat]/messages'
    && error.context?.status === 404
    && error.context?.failureStage === 'http'
    && error.context?.linqFailureKind === 'chat_not_found'
}

export function isDefinitiveLinqIMessageAppCardRejection(
  error: unknown,
): error is VaultCliError {
  const status = error instanceof VaultCliError ? error.context?.status : null
  return error instanceof VaultCliError
    && error.code === 'LINQ_API_REQUEST_FAILED'
    && error.context?.provider === 'linq'
    && error.context?.operation === 'send_imessage_app_card'
    && error.context?.method === 'POST'
    && error.context?.path === '/chats/[chat]/messages'
    && error.context?.failureStage === 'http'
    && error.context?.retryable === false
    && (
      status === 400
      || status === 415
      || status === 422
      || (
        status === 404
        && error.context?.linqFailureKind === 'chat_not_found'
      )
    )
}

export async function sendLinqChatMessage(
  input: {
    chatId: string
    idempotencyKey?: string | null
    media?: readonly LinqMessageMediaInput[] | null
    message: string
    nativeReplyRequested?: true
    replyToMessageId?: string | null
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<LinqMessageSendResponse> {
  const split = splitTrailingHttpsLink(
    sanitizeUserFacingMessageLinks(input.message),
  )
  if (!split.linkUrl) {
    return sendLinqChatMessageParts(input, dependencies)
  }

  const hasPrimaryMessage =
    split.message.trim().length > 0 || (input.media?.length ?? 0) > 0
  if (!hasPrimaryMessage) {
    if (input.nativeReplyRequested === true) {
      return sendLinqChatMessageParts(
        {
          ...input,
          message: split.linkUrl,
        },
        dependencies,
      )
    }
    return sendLinqChatRichLinkWithTextFallback(
      {
        chatId: input.chatId,
        idempotencyKey: input.idempotencyKey,
        linkUrl: split.linkUrl,
      },
      dependencies,
    )
  }

  const primaryResponse = await sendLinqChatMessageParts(
    {
      ...input,
      message: split.message,
    },
    dependencies,
  )
  const primaryMessageId = normalizeNullableString(
    primaryResponse.message?.id ?? null,
  )
  let linkResponse: LinqMessageSendResponse
  try {
    linkResponse = await sendLinqChatRichLinkWithTextFallback(
      {
        chatId: input.chatId,
        idempotencyKey: buildLinqRichLinkIdempotencyKey(input.idempotencyKey),
        linkUrl: split.linkUrl,
      },
      dependencies,
    )
  } catch (error) {
    throw createLinqRichLinkPartialDeliveryFailure(
      error,
      input.idempotencyKey ?? null,
      primaryResponse.providerMessageEffects ?? [],
      collectLinqProviderMessageIds(primaryMessageId),
      input.chatId,
    )
  }
  const providerMessageIds = collectLinqProviderMessageIds(
    primaryMessageId,
    linkResponse.message?.id,
  )
  const providerMessageEffects = [
    ...(primaryResponse.providerMessageEffects ?? []),
    ...(linkResponse.providerMessageEffects ?? []),
  ]
  if (providerMessageIds.length !== 2) {
    throw createLinqRichLinkPartialDeliveryFailure(
      new Error(
        'Linq did not return an identity for every accepted rich-link message.',
      ),
      input.idempotencyKey ?? null,
      providerMessageEffects,
      providerMessageIds,
      input.chatId,
    )
  }
  return {
    ...linkResponse,
    ...(providerMessageEffects.length > 0 ? { providerMessageEffects } : {}),
    providerMessageIds,
  }
}

async function sendLinqChatMessageParts(
  input: {
    chatId: string
    idempotencyKey?: string | null
    media?: readonly LinqMessageMediaInput[] | null
    message: string
    nativeReplyRequested?: true
    replyToMessageId?: string | null
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  },
): Promise<LinqMessageSendResponse> {
  const chatId = normalizeRequiredString(input.chatId, 'chat id')
  const message = normalizeNullableString(input.message) ?? ''
  const idempotencyKey = normalizeNullableString(input.idempotencyKey)
  const replyToMessageId = normalizeNullableString(input.replyToMessageId)
  const body = buildLinqMessageBody({
    idempotencyKey: input.idempotencyKey,
    media: input.media ?? [],
    message,
    operation: 'send_message',
    ...(input.nativeReplyRequested === true ? { nativeReplyRequested: true } : {}),
    replyToMessageId,
  })

  const response = await sendLinqChatMessageBody({
    body,
    chatId,
    idempotencyKey,
    operation: 'send_message',
    replyToMessageId:
      input.nativeReplyRequested === true ? replyToMessageId : null,
  }, dependencies)
  const providerMessageEffects = buildLinqProviderMessageEffects({
    body,
    providerMessageId: response.message?.id,
  })
  return {
    ...response,
    ...(providerMessageEffects.length > 0 ? { providerMessageEffects } : {}),
  }
}

async function sendLinqChatRichLink(
  input: {
    chatId: string
    idempotencyKey?: string | null
    linkUrl: string
    nativeReplyRequested?: true
    replyToMessageId?: string | null
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  },
): Promise<LinqMessageSendResponse> {
  const chatId = normalizeRequiredString(input.chatId, 'chat id')
  const idempotencyKey = normalizeNullableString(input.idempotencyKey)
  const replyToMessageId = input.nativeReplyRequested === true
    ? normalizeRequiredString(input.replyToMessageId, 'native reply target message id')
    : null

  const body = buildLinqRichLinkMessageBody({
    idempotencyKey,
    linkUrl: input.linkUrl,
    replyToMessageId,
  })
  const response = await sendLinqChatMessageBody({
    body,
    chatId,
    idempotencyKey,
    operation: 'send_message',
    replyToMessageId,
  }, dependencies)
  const providerMessageEffects = buildLinqProviderMessageEffects({
    body,
    providerMessageId: response.message?.id,
  })
  return {
    ...response,
    ...(providerMessageEffects.length > 0 ? { providerMessageEffects } : {}),
  }
}

async function sendLinqChatRichLinkWithTextFallback(
  input: {
    chatId: string
    idempotencyKey?: string | null
    linkUrl: string
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  },
): Promise<LinqMessageSendResponse> {
  try {
    return await sendLinqChatRichLink(input, dependencies)
  } catch (error) {
    if (!isDefinitiveLinqRichLinkRejection(error)) {
      throw error
    }
  }

  return sendLinqChatMessageParts(
    {
      chatId: input.chatId,
      idempotencyKey: buildLinqRichLinkFallbackIdempotencyKey(input.idempotencyKey),
      message: input.linkUrl,
    },
    dependencies,
  )
}

function isDefinitiveLinqRichLinkRejection(error: unknown): boolean {
  const status = error instanceof VaultCliError ? error.context?.status : null
  return error instanceof VaultCliError
    && error.code === 'LINQ_API_REQUEST_FAILED'
    && error.context?.failureStage === 'http'
    && error.context?.retryable === false
    && (status === 400 || status === 415 || status === 422)
}

async function sendLinqChatMessageBody(
  input: {
    body: MessageSendParams
    chatId: string
    idempotencyKey: string | null
    operation: 'send_imessage_app_card' | 'send_message'
    replyToMessageId: string | null
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  },
): Promise<LinqMessageSendResponse> {
  const response = await requestLinqSdk<MessageSendResponse>({
    body: input.body,
    details: {
      hasIdempotencyKey: input.idempotencyKey !== null,
      hasReplyToMessageId: input.replyToMessageId !== null,
      operation: input.operation,
      provider: 'linq',
    },
    env: dependencies.env ?? process.env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/messages`,
    request: (client, signal) =>
      client.chats.messages.send(input.chatId, input.body, { signal }),
    signal: dependencies.signal,
  })
  requireLinqPrimaryMessageId({
    messageId: response.message?.id,
    operation: input.operation,
  })
  return response
}

export async function checkLinqIMessageCapability(
  input: {
    address: string
    from?: string | null
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<boolean> {
  const address = normalizeRequiredString(input.address, 'capability address')
  const from = normalizeNullableString(input.from)
  const body: CapabilityCheckIMessageParams = {
    address,
  }
  if (from) body.from = from
  const response = await requestLinqSdk({
    allowRateLimitRetries: false,
    body,
    details: {
      operation: 'check_imessage_capability',
      provider: 'linq',
    },
    env: dependencies.env ?? process.env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'POST',
    path: '/capability/check_imessage',
    request: (client, signal) => client.capability.checkIMessage(body, { signal }),
    signal: dependencies.signal,
    singleAttemptTimeoutMs: LINQ_IMESSAGE_CAPABILITY_TIMEOUT_MS,
  })
  if (typeof response?.available !== 'boolean') {
    throw new VaultCliError(
      'LINQ_API_REQUEST_FAILED',
      'Linq capability response was missing a boolean availability.',
      {
        failureStage: 'http',
        operation: 'check_imessage_capability',
        provider: 'linq',
        retryable: true,
      },
    )
  }
  return response.available
}

export async function sendLinqIMessageAppCard(
  input: {
    card: AssistantResponseCard
    chatId: string
    idempotencyKey: string
    companionMessage?: string | null
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<LinqMessageSendResponse> {
  const chatId = normalizeRequiredString(input.chatId, 'chat id')
  const idempotencyKey = normalizeRequiredString(
    input.idempotencyKey,
    'iMessage app card idempotency key',
  )
  const note = readSleepSummaryNote(input.card, input.companionMessage)
  if (note) {
    assertLinqMessagePartsWithinLimits({
      message: note,
      operation: 'send_message',
      requestAttachmentMediaPartCount: 0,
      requestMediaPartCount: 0,
      requestPublicUrlMediaPartCount: 0,
    })
  }
  const body: MessageSendParams = {
    message: {
      preferred_service: 'iMessage',
      idempotency_key: buildLinqProviderIdempotencyKey(idempotencyKey),
      parts: [{
        type: 'imessage_app',
        app: {
          name: 'Murph',
          team_id: 'G9DJH2XUMK',
          bundle_id: 'ai.withmurph.app.messages',
          app_store_id: 6786145859,
        },
        interactive: input.card.kind !== 'sleep_summary'
          || (dependencies.env ?? process.env)[MURPH_NATIVE_SLEEP_CARD_ENABLED_ENV] === '1',
        url: buildLinqIMessageAppCardUrl(input.card),
        fallback_text: buildLinqIMessageAppFallbackText(input.card),
        layout: buildLinqIMessageAppLayout(input.card, input.companionMessage),
      }],
    },
  }

  const cardResponse = await sendLinqChatMessageBody({
    body,
    chatId,
    idempotencyKey,
    operation: 'send_imessage_app_card',
    replyToMessageId: null,
  }, dependencies)
  const providerMessageEffects = buildLinqProviderMessageEffects({
    body,
    providerMessageId: cardResponse.message.id,
  })
  if (!note) return { ...cardResponse, providerMessageEffects }

  const cardMessageIds = collectLinqProviderMessageIds(cardResponse.message.id)
  try {
    const noteResponse = await sendLinqChatMessageParts({
      chatId,
      idempotencyKey: `${idempotencyKey}:note`,
      message: note,
    }, dependencies)
    const providerMessageIds = collectLinqProviderMessageIds(
      cardResponse.message.id,
      noteResponse.message.id,
    )
    if (providerMessageIds.length !== 2) {
      throw new Error('Linq did not return distinct identities for the card and note.')
    }
    return {
      ...noteResponse,
      providerMessageIds,
      providerMessageEffects: [
        ...providerMessageEffects,
        ...(noteResponse.providerMessageEffects ?? []),
      ],
    }
  } catch (error) {
    throw createLinqRichLinkPartialDeliveryFailure(
      error,
      idempotencyKey,
      providerMessageEffects,
      cardMessageIds,
      chatId,
    )
  }
}

async function createLinqAttachmentUpload(
  input: {
    contentType: string
    filename: string
    sizeBytes: number
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<CreateLinqAttachmentUploadResult> {
  const contentType = normalizeRequiredString(input.contentType, 'attachment content type')
  const filename = normalizeRequiredString(input.filename, 'attachment filename')
  const sizeBytes = normalizeLinqAttachmentSizeBytes(input.sizeBytes)
  const body: AttachmentCreateParams = {
    content_type: normalizeLinqSupportedContentType(contentType),
    filename,
    size_bytes: sizeBytes,
  }
  return requestLinqSdk<CreateLinqAttachmentUploadResult>({
    allowRateLimitRetries: false,
    body,
    details: {
      operation: 'create_attachment_upload',
      provider: 'linq',
      requestAttachmentBytes: sizeBytes,
      requestAttachmentContentType: contentType,
    },
    env: dependencies.env ?? process.env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'POST',
    path: '/attachments',
    request: async (client, signal) => {
      const response = await client.attachments.create(body, { signal }).asResponse()
      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        throw createLinqAttachmentReservationResponseError({
          message: 'Linq attachment upload response was not valid JSON.',
          responseBodyKind: 'invalid_json',
          status: response.status,
        })
      }
      return parseLinqAttachmentUploadResponse(payload, response.status)
    },
    signal: dependencies.signal,
  })
}

async function uploadLinqAttachmentBytes(
  input: {
    bytes: Uint8Array
    requiredHeaders: Record<string, string>
    uploadUrl: string
  },
  dependencies: Pick<
    {
      fetchImplementation?: LinqFetch
      signal?: AbortSignal
    },
    'fetchImplementation' | 'signal'
  > = {},
): Promise<void> {
  const bytes = normalizeLinqAttachmentBytes(input.bytes)
  const uploadUrl = normalizeLinqAttachmentUploadUrl(input.uploadUrl)
  const headers = normalizeLinqRequiredHeaders(input.requiredHeaders)
  const fetchImplementation =
    dependencies.fetchImplementation ?? globalThis.fetch?.bind(globalThis)
  if (typeof fetchImplementation !== 'function') {
    throw createLinqConfigurationError(
      'LINQ_UNAVAILABLE',
      'Linq access requires fetch support in the current Node.js runtime.',
      {
        operation: 'create_attachment_upload',
        provider: 'linq',
      },
    )
  }

  const details: LinqSafeRequestDetails = {
    operation: 'create_attachment_upload',
    provider: 'linq',
    requestAttachmentBytes: bytes.byteLength,
    requestAttachmentHeaderCount: Object.keys(headers).length,
  }
  const body = new Blob([copyUint8ArrayToArrayBuffer(bytes)], {
    type: headers['content-type'] ?? 'application/octet-stream',
  })
  const timeout = createTimeoutAbortController(
    dependencies.signal,
    LINQ_HTTP_TIMEOUT_MS,
  )
  let lastRetryableFailure: VaultCliError | null = null

  try {
    await requestJsonWithRetry<void, LinqFetchResponse>({
      createHttpError: async (response) => {
        const failure = await createLinqHttpError(
          response,
          details,
          'PUT',
          '[presigned-upload]',
          false,
          true,
        )
        if (isRetryableLinqRequestError(failure)) {
          lastRetryableFailure = failure
        }
        return failure
      },
      fetchResponse: async () => {
        if (timeout.signal.aborted) {
          if (dependencies.signal?.aborted) {
            dependencies.signal.throwIfAborted()
          }
          if (lastRetryableFailure) {
            throw lastRetryableFailure
          }
          timeout.signal.throwIfAborted()
        }
        try {
          // provider-request-boundary-allow-next-line: linq-presigned-bytes
          return await fetchImplementation(uploadUrl, {
            body,
            headers,
            method: 'PUT',
            redirect: 'error',
            signal: timeout.signal,
          })
        } catch (error) {
          if (dependencies.signal?.aborted) {
            throw error
          }
          const failure = createLinqRequestError({
            details,
            error,
            method: 'PUT',
            path: '[presigned-upload]',
            requestOrigin: readRequestOrigin(uploadUrl),
            retryable: true,
            timedOut: timeout.timedOut(),
            timeoutMs: LINQ_HTTP_TIMEOUT_MS,
          })
          lastRetryableFailure = failure
          throw failure
        }
      },
      isRetryableError: isRetryableLinqRequestError,
      maxAttempts: LINQ_HTTP_MAX_ATTEMPTS,
      parseResponse: () => undefined,
      signal: timeout.signal,
      waitForRetryDelay: async (attempt, signal, responseHeaders) => {
        try {
          await waitForLinqRetryDelay(attempt, signal, responseHeaders)
        } catch (error) {
          if (dependencies.signal?.aborted) {
            throw error
          }
          if (timeout.timedOut() && lastRetryableFailure) {
            throw lastRetryableFailure
          }
          throw error
        }
      },
    })
  } catch (error) {
    if (!isRetryableLinqRequestError(error)) {
      throw error
    }
    throw new VaultCliError(error.code, error.message, {
      ...error.context,
      retryable: false,
    })
  } finally {
    timeout.cleanup()
  }
}

export async function uploadLinqAttachment(
  input: {
    bytes: Uint8Array
    contentType: string
    filename: string
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    publicFetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<{ attachmentId: string }> {
  const bytes = normalizeLinqAttachmentBytes(input.bytes)
  const upload = await createLinqAttachmentUpload(
    {
      contentType: input.contentType,
      filename: input.filename,
      sizeBytes: bytes.byteLength,
    },
    {
      env: dependencies.env,
      fetchImplementation: dependencies.fetchImplementation,
      ...(dependencies.signal ? { signal: dependencies.signal } : {}),
    },
  )
  await uploadLinqAttachmentBytes(
    {
      bytes,
      requiredHeaders: upload.requiredHeaders,
      uploadUrl: upload.uploadUrl,
    },
    {
      fetchImplementation:
        dependencies.publicFetchImplementation
        ?? dependencies.fetchImplementation,
      ...(dependencies.signal ? { signal: dependencies.signal } : {}),
    },
  )

  return { attachmentId: upload.attachmentId }
}

export async function sendLinqVoiceMemo(
  input: {
    attachmentId: string
    chatId: string
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<SendLinqVoiceMemoResult> {
  const chatId = normalizeRequiredString(input.chatId, 'chat id')
  const attachmentId = normalizeRequiredString(input.attachmentId, 'attachment id')
  const body: ChatSendVoicememoParams = {
    attachment_id: attachmentId,
  }
  const response = await requestLinqSdk<ChatSendVoicememoResponse>({
    body,
    details: {
      hasIdempotencyKey: false,
      operation: 'send_voice_memo',
      provider: 'linq',
    },
    env: dependencies.env ?? process.env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'POST',
    path: `/chats/${encodeURIComponent(chatId)}/voicememo`,
    request: (client, signal) => client.chats.sendVoicememo(chatId, body, { signal }),
    signal: dependencies.signal,
  })

  return parseLinqVoiceMemoResponse({
    attachmentId,
    chatId,
    response,
  })
}

export async function deleteLinqMessage(
  input: {
    messageId: string
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<void> {
  const messageId = normalizeRequiredString(input.messageId, 'message id')

  try {
    await requestLinqSdk<void>({
      allowDeleteRetries: true,
      details: {
        operation: 'delete_message',
        provider: 'linq',
      },
      env: dependencies.env ?? process.env,
      fetchImplementation: dependencies.fetchImplementation,
      method: 'DELETE',
      path: `/messages/${encodeURIComponent(messageId)}`,
      request: (client, signal) => client.messages.delete(messageId, { signal }),
      signal: dependencies.signal,
    })
  } catch (error) {
    if (isLinqNotFoundError(error)) {
      return
    }

    throw error
  }
}

export async function setLinqMessageReaction(
  input: {
    reaction: AssistantMessageReaction
    targetMessageId: string
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<LinqMessageReactionDelivery> {
  const targetMessageId = normalizeRequiredString(
    input.targetMessageId,
    'message id',
  )
  const body: MessageAddReactionParams = {
    operation: 'add',
    type: resolveLinqReactionType(input.reaction),
  }

  await requestLinqSdk<MessageAddReactionResponse>({
    body,
    details: {
      hasIdempotencyKey: false,
      operation: 'set_message_reaction',
      provider: 'linq',
    },
    env: dependencies.env ?? process.env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'POST',
    path: `/messages/${encodeURIComponent(targetMessageId)}/reactions`,
    request: (client, signal) => client.messages.addReaction(targetMessageId, body, { signal }),
    signal: dependencies.signal,
  })

  return {
    reaction: input.reaction,
    targetMessageId,
  }
}

export async function startLinqChatTypingIndicator(
  input: {
    chatId: string
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<void> {
  const chatId = normalizeRequiredString(input.chatId, 'chat id')

  await requestLinqSdk<void>({
    details: {
      operation: 'typing_start',
      provider: 'linq',
    },
    env: dependencies.env ?? process.env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'POST',
    path: `/chats/${encodeURIComponent(chatId)}/typing`,
    request: (client, signal) => client.chats.typing.start(chatId, { signal }),
    signal: dependencies.signal,
  })
}

export async function stopLinqChatTypingIndicator(
  input: {
    chatId: string
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<void> {
  const chatId = normalizeRequiredString(input.chatId, 'chat id')

  await requestLinqSdk<void>({
    details: {
      operation: 'typing_stop',
      provider: 'linq',
    },
    env: dependencies.env ?? process.env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'DELETE',
    path: `/chats/${encodeURIComponent(chatId)}/typing`,
    request: (client, signal) => client.chats.typing.stop(chatId, { signal }),
    signal: dependencies.signal,
  })
}

export async function markLinqChatRead(
  input: {
    chatId: string
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<void> {
  const chatId = normalizeRequiredString(input.chatId, 'chat id')

  await requestLinqSdk<void>({
    details: {
      operation: 'mark_read',
      provider: 'linq',
    },
    env: dependencies.env ?? process.env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'POST',
    path: `/chats/${encodeURIComponent(chatId)}/read`,
    request: (client, signal) => client.chats.markAsRead(chatId, { signal }),
    signal: dependencies.signal,
  })
}

export async function createLinqChat(
  input: {
    from: string
    idempotencyKey?: string | null
    media?: readonly LinqMessageMediaInput[] | null
    message: string
    to: readonly string[]
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<CreateLinqChatResult> {
  const split = splitTrailingHttpsLink(
    sanitizeUserFacingMessageLinks(input.message),
  )
  if (!split.linkUrl) {
    if (containsHttpUrlText(input.message)) {
      throw new VaultCliError(
        'LINQ_INVALID_INPUT',
        'A new Linq chat cannot include URL text in its first message.',
      )
    }
    return createLinqChatWithPrimaryMessage(input, dependencies)
  }

  if (split.message.trim().length === 0 && (input.media?.length ?? 0) === 0) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'A new Linq chat with a rich link must include caller-supplied text or media.',
    )
  }
  if (containsHttpUrlText(split.message)) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'A new Linq chat cannot include URL text in its first message.',
    )
  }

  const result = await createLinqChatWithPrimaryMessage(
    {
      ...input,
      message: split.message,
    },
    dependencies,
  )
  const chatId = requireLinqCreatedChatIdForRichLink(result)
  const primaryMessageId = result.messageId
  let linkResponse: LinqMessageSendResponse
  try {
    linkResponse = await sendLinqChatRichLinkWithTextFallback(
      {
        chatId,
        idempotencyKey: buildLinqRichLinkIdempotencyKey(input.idempotencyKey),
        linkUrl: split.linkUrl,
      },
      dependencies,
    )
  } catch (error) {
    throw createLinqRichLinkPartialDeliveryFailure(
      error,
      input.idempotencyKey ?? null,
      result.providerMessageEffects ?? [],
      collectLinqProviderMessageIds(primaryMessageId),
      chatId,
    )
  }
  const linkMessageId = normalizeNullableString(linkResponse.message?.id ?? null)
  const providerMessageIds = collectLinqProviderMessageIds(
    primaryMessageId,
    linkMessageId,
  )
  const providerMessageEffects = [
    ...(result.providerMessageEffects ?? []),
    ...(linkResponse.providerMessageEffects ?? []),
  ]
  if (providerMessageIds.length !== 2) {
    throw createLinqRichLinkPartialDeliveryFailure(
      new Error(
        'Linq did not return an identity for every accepted rich-link message.',
      ),
      input.idempotencyKey ?? null,
      providerMessageEffects,
      providerMessageIds,
      chatId,
    )
  }
  return {
    ...result,
    messageId: linkMessageId,
    ...(providerMessageEffects.length > 0 ? { providerMessageEffects } : {}),
    providerMessageIds,
  }
}

async function createLinqChatWithPrimaryMessage(
  input: {
    from: string
    idempotencyKey?: string | null
    media?: readonly LinqMessageMediaInput[] | null
    message: string
    to: readonly string[]
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  },
): Promise<CreateLinqChatResult & { messageId: string }> {
  const from = normalizeRequiredString(input.from, 'from')
  const recipients = normalizeLinqStringList(input.to, 'recipient')
  const idempotencyKey = normalizeNullableString(input.idempotencyKey)
  const messageBody = buildLinqMessageBody({
    idempotencyKey: input.idempotencyKey,
    media: input.media ?? [],
    message: input.message,
    operation: 'create_chat',
  })
  const body: ChatCreateParams = {
    from,
    message: messageBody.message,
    to: recipients,
  }
  const response = await requestLinqSdk<ChatCreateResponse>({
    body,
    details: {
      hasIdempotencyKey: idempotencyKey !== null,
      operation: 'create_chat',
      provider: 'linq',
      recipientCount: recipients.length,
    },
    env: dependencies.env ?? process.env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'POST',
    path: '/chats',
    request: (client, signal) => client.chats.create(body, { signal }),
    signal: dependencies.signal,
  })

  const messageId = requireLinqPrimaryMessageId({
    messageId: response.chat?.message?.id,
    operation: 'create_chat',
  })
  const providerMessageEffects = buildLinqProviderMessageEffects({
    body: messageBody,
    providerMessageId: messageId,
  })
  return {
    chatId: normalizeNullableString(response.chat?.id ?? null),
    messageId,
    ...(providerMessageEffects.length > 0 ? { providerMessageEffects } : {}),
  }
}

function requireLinqCreatedChatIdForRichLink(result: CreateLinqChatResult): string {
  const chatId = normalizeNullableString(result.chatId)
  if (chatId) {
    return chatId
  }

  throw new VaultCliError(
    'LINQ_API_REQUEST_FAILED',
    'Linq chat create response was missing a chat id for the rich-link follow-up.',
    {
      failureStage: 'http',
      method: 'POST',
      operation: 'create_chat',
      path: '/chats',
      provider: 'linq',
      retryable: true,
    },
  )
}

function requireLinqPrimaryMessageId(input: {
  messageId: unknown
  operation: 'create_chat' | 'send_imessage_app_card' | 'send_message'
}): string {
  const messageId = normalizeNullableString(
    typeof input.messageId === 'string' ? input.messageId : null,
  )
  if (messageId) {
    return messageId
  }

  throw Object.assign(
    new VaultCliError(
      'LINQ_API_REQUEST_FAILED',
      'Linq response was missing the primary message identity.',
      {
        failureStage: 'http',
        operation: input.operation,
        provider: 'linq',
        retryable: true,
      },
    ),
    { deliveryMayHaveSucceeded: true as const },
  )
}

function collectLinqProviderMessageIds(
  ...values: readonly unknown[]
): string[] {
  const output: string[] = []
  for (const value of values) {
    const messageId = normalizeNullableString(
      typeof value === 'string' ? value : null,
    )
    if (messageId && !output.includes(messageId)) {
      output.push(messageId)
    }
  }
  return output
}

function buildLinqProviderMessageEffects(input: {
  body: MessageSendParams
  providerMessageId: unknown
}): AssistantProviderMessageEffect[] {
  const providerMessageId = normalizeNullableString(
    typeof input.providerMessageId === 'string'
      ? input.providerMessageId
      : null,
  )
  if (!providerMessageId) {
    return []
  }

  const textParts = (input.body.message.parts ?? []).filter(
    (part): part is TextPart => part.type === 'text',
  )
  const text = textParts.length > 0
    ? textParts.map((part) => part.value).join('')
    : null
  return [{
    ...(input.body.message.parts?.some((part) => part.type === 'media') === true
      ? { carriesIntentMedia: true as const }
      : {}),
    message: typeof text === 'string' && text.length > 0 ? text : null,
    providerMessageId,
  }]
}

function createLinqRichLinkPartialDeliveryFailure(
  error: unknown,
  idempotencyKey: string | null,
  providerMessageEffects: AssistantProviderMessageEffect[],
  providerMessageIds: string[],
  providerThreadId: string,
): VaultCliError & {
  deliveryMayHaveSucceeded: true
  providerMessageId: string | null
  providerMessageIds: string[]
  providerThreadId: string
  target: string
  targetKind: 'thread'
} {
  const failure = new VaultCliError(
    'ASSISTANT_LINQ_RICH_LINK_PARTIAL_DELIVERY',
    'iMessage rich-link delivery could not confirm both provider messages after the primary request was accepted; deterministic recovery must reuse the same provider keys.',
    {
      idempotencyKey,
      providerMessageEffects,
      providerMessageIds,
      providerThreadId,
      target: providerThreadId,
      targetKind: 'thread',
    },
  )

  return Object.assign(failure, {
    cause: error,
    deliveryMayHaveSucceeded: true as const,
    providerMessageId: providerMessageIds.at(-1) ?? null,
    providerMessageIds,
    providerThreadId,
    target: providerThreadId,
    targetKind: 'thread' as const,
  })
}

export async function createLinqWebhookSubscription(
  input: {
    phoneNumbers?: readonly string[] | null
    subscribedEvents: readonly string[]
    targetUrl: string
  },
  dependencies: {
    env?: NodeJS.ProcessEnv
    fetchImplementation?: LinqFetch
    signal?: AbortSignal
  } = {},
): Promise<CreateLinqWebhookSubscriptionResult> {
  const phoneNumbers = input.phoneNumbers && input.phoneNumbers.length > 0
    ? normalizeLinqStringList(input.phoneNumbers, 'phone number')
    : null
  const subscribedEvents = normalizeLinqWebhookEventTypeList(input.subscribedEvents)
  const body: WebhookSubscriptionCreateParams = {
    subscribed_events: subscribedEvents,
    target_url: normalizeRequiredString(input.targetUrl, 'target url'),
  }
  if (phoneNumbers) {
    body.phone_numbers = phoneNumbers
  }
  const response = await requestLinqSdk<WebhookSubscriptionCreateResponse>({
    body,
    details: {
      operation: 'create_webhook_subscription',
      phoneNumberCount: phoneNumbers?.length ?? 0,
      provider: 'linq',
      subscribedEventCount: subscribedEvents.length,
    },
    env: dependencies.env ?? process.env,
    fetchImplementation: dependencies.fetchImplementation,
    method: 'POST',
    path: '/webhook-subscriptions',
    request: (client, signal) => client.webhookSubscriptions.create(body, { signal }),
    signal: dependencies.signal,
  })

  return {
    createdAt: normalizeNullableString(response.created_at ?? null),
    id: normalizeNullableString(response.id ?? null),
    isActive: typeof response.is_active === 'boolean' ? response.is_active : null,
    phoneNumbers: normalizeLinqOptionalStringList(response.phone_numbers),
    signingSecret: normalizeNullableString(response.signing_secret ?? null),
    subscribedEvents: normalizeLinqOptionalStringList(response.subscribed_events),
    targetUrl: normalizeNullableString(response.target_url ?? null),
    updatedAt: normalizeNullableString(response.updated_at ?? null),
  }
}

type LinqHttpMethod = 'DELETE' | 'GET' | 'POST' | 'PUT'

type LinqSdkErrorResponse = {
  bodyKind?: string
  headers: Headers
  payload: unknown | null
  rawText: string | null
  status: number
}

type LinqSdkAttemptState = {
  errorResponse: LinqSdkErrorResponse | null
  requestOrigin: string | null
  transportError: unknown | null
}

class LinqSdkResponseTooLargeError extends Error {
  readonly headers: Headers
  readonly status: number

  constructor(status: number, headers: Headers) {
    super('Linq SDK response exceeded the configured byte limit.')
    this.name = 'LinqSdkResponseTooLargeError'
    this.headers = headers
    this.status = status
  }
}

async function requestLinqSdk<T>(input: {
  allowDeleteRetries?: boolean
  allowRateLimitRetries?: boolean
  body?: LinqJsonRequestBody
  details: LinqSafeRequestDetails
  env: NodeJS.ProcessEnv
  fetchImplementation?: LinqFetch
  method: LinqHttpMethod
  path: string
  request(client: LinqAPIV3, signal: AbortSignal | undefined): Promise<T>
  signal?: AbortSignal
  singleAttemptTimeoutMs?: number
}): Promise<T> {
  const runtime = resolveLinqSdkRuntime(input)
  const diagnosticPath = sanitizeLinqPathForDiagnostics(input.path)
  const serializedBody = input.body === undefined
    ? undefined
    : JSON.stringify(input.body)
  const details: LinqSafeRequestDetails = {
    ...input.details,
    ...buildLinqRequestBodyDiagnostics(input.body, serializedBody),
    path: diagnosticPath,
  }
  const timeoutMs = input.singleAttemptTimeoutMs ?? LINQ_HTTP_TIMEOUT_MS
  const maxAttempts = input.singleAttemptTimeoutMs === undefined
    ? LINQ_HTTP_MAX_ATTEMPTS
    : 1

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    input.signal?.throwIfAborted()
    const state: LinqSdkAttemptState = {
      errorResponse: null,
      requestOrigin: null,
      transportError: null,
    }
    const client = createLinqSdkClient({
      apiRoot: runtime.apiRoot,
      fetchImplementation: runtime.fetchImplementation,
      state,
      timeoutMs,
      token: runtime.token,
    })

    try {
      return await input.request(client, input.signal)
    } catch (error) {
      if (input.signal?.aborted) {
        input.signal.throwIfAborted()
      }

      const failure = normalizeLinqSdkRequestFailure({
        allowDeleteRetries: input.allowDeleteRetries === true,
        allowRateLimitRetries: input.allowRateLimitRetries !== false,
        details,
        error,
        method: input.method,
        path: diagnosticPath,
        state,
        timeoutMs,
      })
      if (!isRetryableLinqRequestError(failure) || attempt >= maxAttempts) {
        throw failure
      }

      await waitForLinqRetryDelay(
        attempt,
        input.signal,
        state.errorResponse?.headers
          ?? (error instanceof APIError ? error.headers : undefined),
      )
    }
  }

  throw new Error('Unreachable Linq SDK retry state.')
}

function resolveLinqSdkRuntime(input: {
  details: LinqSafeRequestDetails
  env: NodeJS.ProcessEnv
  fetchImplementation?: LinqFetch
}): {
  apiRoot: string
  fetchImplementation: LinqFetch
  token: string
} {
  const token = resolveLinqApiToken(input.env)
  if (!token) {
    throw createLinqConfigurationError(
      'LINQ_API_TOKEN_REQUIRED',
      'Linq access requires LINQ_API_TOKEN.',
      input.details,
    )
  }

  const fetchImplementation = input.fetchImplementation ?? resolveDefaultLinqFetch()
  if (!fetchImplementation) {
    throw createLinqConfigurationError(
      'LINQ_UNAVAILABLE',
      'Linq access requires fetch support in the current Node.js runtime.',
      input.details,
    )
  }

  return {
    apiRoot: normalizeLinqBaseUrl(
      resolveLinqApiBaseUrl(input.env) ?? DEFAULT_LINQ_API_BASE_URL,
    ),
    fetchImplementation,
    token,
  }
}

function resolveDefaultLinqFetch(): LinqFetch | null {
  if (typeof globalThis.fetch !== 'function') {
    return null
  }
  return (input, init) => globalThis.fetch(input, init)
}

function createLinqSdkClient(input: {
  apiRoot: string
  fetchImplementation: LinqFetch
  state: LinqSdkAttemptState
  timeoutMs: number
  token: string
}): LinqAPIV3 {
  return new LinqAPIV3({
    apiKey: input.token,
    baseURL: LINQ_SDK_BASE_URL,
    fetch: createLinqSdkFetch(input),
    logLevel: 'off',
    maxRetries: 0,
    timeout: input.timeoutMs,
  })
}

function createLinqSdkFetch(input: {
  apiRoot: string
  fetchImplementation: LinqFetch
  state: LinqSdkAttemptState
}): (
  request: string | URL | Request,
  init?: RequestInit,
) => Promise<Response> {
  return async (request, init) => {
    const url = mapLinqSdkRequestUrl(request, input.apiRoot)
    input.state.requestOrigin = readRequestOrigin(url)
    let response: LinqFetchResponse
    try {
      response = await input.fetchImplementation.call(undefined, url, {
        ...(init?.body === null || init?.body === undefined
          ? {}
          : { body: normalizeLinqSdkRequestBody(init.body) }),
        headers: normalizeLinqSdkRequestHeaders(init?.headers),
        method: normalizeNullableString(init?.method) ?? 'GET',
        redirect: 'manual',
        ...(init?.signal ? { signal: init.signal } : {}),
      })
    } catch (error) {
      input.state.transportError = error
      throw error
    }
    return await bufferLinqSdkResponse(
      response,
      input.state,
      LINQ_SDK_RESPONSE_MAX_BYTES,
    )
  }
}

function mapLinqSdkRequestUrl(
  request: string | URL | Request,
  apiRoot: string,
): string {
  const source = new URL(
    typeof request === 'string'
      ? request
      : request instanceof URL
        ? request.toString()
        : request.url,
  )
  const sdkBase = new URL(LINQ_SDK_BASE_URL)
  if (
    source.origin !== sdkBase.origin
    || !/^\/v3(?:\/|$)/u.test(source.pathname)
  ) {
    throw new TypeError('Linq SDK emitted an unexpected request URL.')
  }

  const relativePath = encodeLinqSdkPath(
    source.pathname.replace(/^\/v3\/?/u, ''),
  )
  const target = new URL(buildLinqRequestUrl(apiRoot, relativePath))
  target.search = source.search
  return target.toString()
}

function encodeLinqSdkPath(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) => encodeURIComponent(decodeURIComponent(segment)))
    .join('/')
}

function normalizeLinqSdkRequestBody(body: BodyInit): string | Blob {
  if (typeof body === 'string' || body instanceof Blob) {
    return body
  }
  throw new TypeError('Linq SDK emitted an unsupported control-plane request body.')
}

function normalizeLinqSdkRequestHeaders(
  headers: HeadersInit | undefined,
): Record<string, string> {
  const source = new Headers(headers)
  const normalized: Record<string, string> = {}
  for (const name of ['authorization', 'content-type', 'idempotency-key']) {
    const value = source.get(name)
    if (value !== null) {
      normalized[name] = value
    }
  }
  return normalized
}

async function bufferLinqSdkResponse(
  response: LinqFetchResponse,
  state: LinqSdkAttemptState,
  maxResponseBytes: number,
): Promise<Response> {
  const headers = normalizeLinqSdkResponseHeaders(response.headers)
  const declaredLength = Number(headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
    await response.body?.cancel().catch(() => undefined)
    state.errorResponse = {
      bodyKind: 'oversize',
      headers,
      payload: null,
      rawText: null,
      status: response.status,
    }
    throw new LinqSdkResponseTooLargeError(response.status, headers)
  }

  const bytes = response.body
    ? await readBoundedLinqSdkStream(
        response.body,
        maxResponseBytes,
        response.status,
        headers,
        state,
      )
    : new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength > maxResponseBytes) {
    state.errorResponse = {
      bodyKind: 'oversize',
      headers,
      payload: null,
      rawText: null,
      status: response.status,
    }
    throw new LinqSdkResponseTooLargeError(response.status, headers)
  }

  if (!response.ok) {
    state.errorResponse = parseLinqSdkErrorResponse(
      bytes,
      response.status,
      headers,
    )
  }

  if (bytes.byteLength > 0) {
    headers.set('content-type', 'application/json')
  }

  const body = bytes.byteLength === 0
    || response.status === 204
    || response.status === 205
    || response.status === 304
    ? null
    : copyLinqSdkResponseBytes(bytes)
  return new Response(body, {
    headers,
    status: response.status,
    ...(response.statusText ? { statusText: response.statusText } : {}),
  })
}

function copyLinqSdkResponseBytes(bytes: Uint8Array): ArrayBuffer {
  const body = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(body).set(bytes)
  return body
}

async function readBoundedLinqSdkStream(
  stream: ReadableStream<Uint8Array>,
  maxResponseBytes: number,
  status: number,
  headers: Headers,
  state: LinqSdkAttemptState,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const next = await reader.read()
    if (next.done) {
      break
    }
    total += next.value.byteLength
    if (total > maxResponseBytes) {
      await reader.cancel().catch(() => undefined)
      state.errorResponse = {
        bodyKind: 'oversize',
        headers,
        payload: null,
        rawText: null,
        status,
      }
      throw new LinqSdkResponseTooLargeError(status, headers)
    }
    chunks.push(next.value)
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function normalizeLinqSdkResponseHeaders(
  source: ResponseHeadersLike | null | undefined,
): Headers {
  if (source instanceof Headers) {
    return new Headers(source)
  }

  const headers = new Headers()
  const record = readRecord(source)
  if (record) {
    for (const [name, value] of Object.entries(record)) {
      if (typeof value === 'string') {
        headers.set(name, value)
      }
    }
  }
  if (source && typeof source.get === 'function') {
    for (const name of [
      'content-length',
      'content-type',
      'retry-after',
      'x-should-retry',
    ]) {
      const value = source.get(name)
      if (value !== null && value !== undefined) {
        headers.set(name, value)
      }
    }
  }
  return headers
}

function parseLinqSdkErrorResponse(
  bytes: Uint8Array,
  status: number,
  headers: Headers,
): LinqSdkErrorResponse {
  const text = new TextDecoder().decode(bytes)
  if (!text.trim()) {
    return {
      headers,
      payload: null,
      rawText: null,
      status,
    }
  }

  try {
    return {
      headers,
      payload: JSON.parse(text),
      rawText: null,
      status,
    }
  } catch {
    return {
      headers,
      payload: null,
      rawText: text,
      status,
    }
  }
}

function normalizeLinqSdkRequestFailure(input: {
  allowDeleteRetries: boolean
  allowRateLimitRetries: boolean
  details: LinqSafeRequestDetails
  error: unknown
  method: LinqHttpMethod
  path: string
  state: LinqSdkAttemptState
  timeoutMs: number
}): Error {
  if (input.error instanceof VaultCliError) {
    return input.error
  }

  const preProviderError = readPreProviderLinqRequestErrorFromChain(input.error)
  if (preProviderError) {
    return preProviderError
  }

  const tooLarge = readLinqSdkResponseTooLargeError(input.error)
  if (tooLarge) {
    return createLinqSdkHttpError({
      ...input,
      errorResponse: input.state.errorResponse ?? {
        bodyKind: 'oversize',
        headers: tooLarge.headers,
        payload: null,
        rawText: null,
        status: tooLarge.status,
      },
    })
  }

  if (input.error instanceof APIError && typeof input.error.status === 'number') {
    return createLinqSdkHttpError({
      ...input,
      errorResponse: input.state.errorResponse ?? {
        headers: input.error.headers ?? new Headers(),
        payload: normalizeLinqSdkApiErrorPayload(input.error.error),
        rawText: null,
        status: input.error.status,
      },
    })
  }

  const timedOut = input.error instanceof APIConnectionTimeoutError
  const transportCause = input.state.transportError
    ?? readLinqSdkTransportCause(input.error)
  return createLinqRequestError({
    details: input.details,
    error: transportCause,
    requestOrigin: input.state.requestOrigin,
    method: input.method,
    path: input.path,
    timedOut,
    timeoutMs: input.timeoutMs,
    retryable: shouldRetryLinqTransportFailure(
      input.method,
      input.allowDeleteRetries,
      input.details.hasIdempotencyKey === true,
    ),
  })
}

function createLinqSdkHttpError(input: {
  allowDeleteRetries: boolean
  allowRateLimitRetries: boolean
  details: LinqSafeRequestDetails
  errorResponse: LinqSdkErrorResponse
  method: LinqHttpMethod
  path: string
}): VaultCliError {
  const responseDiagnostics = input.errorResponse.bodyKind
    ? { responseBodyKind: input.errorResponse.bodyKind }
    : buildLinqErrorResponseDiagnostics(
        input.errorResponse.payload,
        input.errorResponse.rawText,
      )
  const responseTraceId = readSafeLinqResponseHeader(
    input.errorResponse.headers,
    'x-trace-id',
  )
  const linqFailureKind = classifyLinqFailureKind(input.errorResponse.payload)

  return new VaultCliError(
    'LINQ_API_REQUEST_FAILED',
    `Linq request ${input.method} ${input.path} failed with HTTP ${input.errorResponse.status}.`,
    {
      ...input.details,
      ...responseDiagnostics,
      ...(!responseDiagnostics.providerRequestId && responseTraceId
        ? { providerRequestId: responseTraceId }
        : {}),
      failureStage: 'http',
      ...(linqFailureKind ? { linqFailureKind } : {}),
      method: input.method,
      path: input.path,
      retryable: shouldRetryLinqHttpStatus(
        input.method,
        input.errorResponse.status,
        input.allowDeleteRetries,
        input.details.hasIdempotencyKey === true,
        input.allowRateLimitRetries,
      ),
      status: input.errorResponse.status,
    },
  )
}

function normalizeLinqSdkApiErrorPayload(value: unknown): unknown | null {
  if (value === null || value === undefined) {
    return null
  }
  return typeof value === 'string' ? { error: value } : value
}

function readPreProviderLinqRequestErrorFromChain(error: unknown): Error | null {
  let current: unknown = error
  let depth = 0
  while (current !== null && current !== undefined && depth < 8) {
    const preProviderError = readPreProviderLinqRequestError(current)
    if (preProviderError) {
      return preProviderError
    }
    current = readLinqSdkErrorCause(current)
    depth += 1
  }
  return null
}

function readLinqSdkResponseTooLargeError(
  error: unknown,
): LinqSdkResponseTooLargeError | null {
  let current: unknown = error
  let depth = 0
  while (current !== null && current !== undefined && depth < 8) {
    if (current instanceof LinqSdkResponseTooLargeError) {
      return current
    }
    current = readLinqSdkErrorCause(current)
    depth += 1
  }
  return null
}

function readLinqSdkTransportCause(error: unknown): unknown {
  if (
    !(error instanceof APIConnectionError)
    && !(error instanceof APIUserAbortError)
  ) {
    return error
  }

  let current: unknown = error
  let previous: unknown = error
  let depth = 0
  while (current !== null && current !== undefined && depth < 8) {
    previous = current
    const next = readLinqSdkErrorCause(current)
    if (next === undefined) {
      break
    }
    current = next
    depth += 1
  }
  return previous
}

function readLinqSdkErrorCause(error: unknown): unknown {
  return typeof error === 'object'
    && error !== null
    && 'cause' in error
    ? error.cause
    : undefined
}

function createLinqConfigurationError(
  code: 'LINQ_API_TOKEN_REQUIRED' | 'LINQ_UNAVAILABLE',
  message: string,
  details: LinqSafeRequestDetails,
): VaultCliError & { retryable: false } {
  return createAssistantDeliveryBlockedError(code, message, {
    blockKind: 'linq_configuration',
    details: {
      ...details,
      failureStage: 'configuration',
    },
    resume: 'deploy_or_config_change',
  })
}

async function createLinqHttpError(
  response: LinqFetchResponse,
  details: LinqSafeRequestDetails,
  method: LinqHttpMethod,
  path: string,
  allowDeleteRetries: boolean,
  allowRateLimitRetries: boolean,
): Promise<VaultCliError> {
  const { payload, rawText } = await readJsonErrorResponse(response)
  const responseDiagnostics = buildLinqErrorResponseDiagnostics(payload, rawText)
  const responseTraceId = readSafeLinqResponseHeader(
    response.headers,
    'x-trace-id',
  )
  const linqFailureKind = classifyLinqFailureKind(payload)

  return new VaultCliError(
    'LINQ_API_REQUEST_FAILED',
    `Linq request ${method} ${path} failed with HTTP ${response.status}.`,
    {
      ...details,
      ...responseDiagnostics,
      ...(!responseDiagnostics.providerRequestId && responseTraceId
        ? { providerRequestId: responseTraceId }
        : {}),
      failureStage: 'http',
      ...(linqFailureKind ? { linqFailureKind } : {}),
      method,
      path,
      retryable: shouldRetryLinqHttpStatus(
        method,
        response.status,
        allowDeleteRetries,
        details.hasIdempotencyKey === true,
        allowRateLimitRetries,
      ),
      status: response.status,
    },
  )
}

function readSafeLinqResponseHeader(
  headers: ResponseHeadersLike | null | undefined,
  name: string,
): string | null {
  if (!headers) {
    return null
  }
  const rawValue = typeof headers.get === 'function'
    ? headers.get(name)
    : Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1]
  const value = typeof rawValue === 'string' ? rawValue.trim() : ''
  return /^[A-Za-z0-9_.:-]{1,120}$/u.test(value) ? value : null
}

function buildLinqRequestBodyDiagnostics(
  body: LinqJsonRequestBody | undefined,
  serializedBody: string | undefined,
): Partial<LinqSafeRequestDetails> {
  if (!body || !serializedBody) {
    return {}
  }

  const record = readRecord(body)
  if (!record) {
    return {}
  }

  const message = readRecord(record.message)
  const parts = Array.isArray(message?.parts) ? message.parts : []
  const partRecords = parts.map(readRecord).filter((part) => part !== null)
  const mediaParts = partRecords.filter((part) => part.type === 'media')
  const requestMessageLength = parts.reduce((total, part) => {
    const record = readRecord(part)
    return total + (typeof record?.value === 'string' ? record.value.length : 0)
  }, 0)

  return {
    requestAttachmentMediaPartCount:
      mediaParts.filter((part) => typeof part.attachment_id === 'string').length,
    requestBodyShape: summarizeLinqJsonObjectShape(record),
    requestMediaPartCount: mediaParts.length,
    requestMessageLength,
    requestMessagePartCount: parts.length,
    requestPublicUrlMediaPartCount:
      mediaParts.filter((part) => typeof part.url === 'string').length,
    requestPublicUrlMediaFormatSummary: summarizeLinqPublicMediaFormats(mediaParts),
    requestTextPartCount: partRecords.filter((part) => part.type === 'text').length,
  }
}

// URL suffixes describe the request, not the downloaded content type. Unknown
// suffixes collapse to one label; paths, hosts, queries and fragments never leave.
const LINQ_DIAGNOSTIC_MEDIA_FORMATS = [
  'avif', 'bmp', 'gif', 'heic', 'heif', 'jpeg', 'jpg', 'png', 'svg', 'tif',
  'tiff', 'webp',
] as const

function summarizeLinqPublicMediaFormats(parts: Record<string, unknown>[]): string {
  const counts = new Map<string, number>()
  for (const part of parts) {
    if (typeof part.url !== 'string') continue
    let format = 'unknown'
    try {
      const suffix = new URL(part.url).pathname.split('.').at(-1)?.toLowerCase()
      format = LINQ_DIAGNOSTIC_MEDIA_FORMATS.find((value) => value === suffix) ?? 'unknown'
    } catch {
      // Invalid URLs are diagnostics only; request validation owns their rejection.
    }
    counts.set(format, (counts.get(format) ?? 0) + 1)
  }
  return [...counts].sort(([left], [right]) => left.localeCompare(right))
    .map(([format, count]) => `${format}:${count}`).join(',') || 'none'
}

function buildLinqErrorResponseDiagnostics(
  payload: unknown,
  rawText: string | null,
): Partial<LinqSafeRequestDetails> {
  if (rawText !== null) {
    return {
      responseBodyKind: 'text',
      responseBodySha256: hashLinqDiagnosticBody(rawText),
      responseBodyTextLength: rawText.length,
    }
  }

  if (payload === null || payload === undefined) {
    return {
      responseBodyKind: 'empty',
    }
  }

  const serialized = JSON.stringify(payload)

  if (Array.isArray(payload)) {
    return {
      responseBodyKind: 'json_array',
      responseBodySha256: hashLinqDiagnosticBody(serialized),
      responseBodyTextLength: serialized.length,
    }
  }

  if (typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const keys = Object.keys(record).sort()
    const safeKeys = keys.filter(isSafeLinqResponseBodyKey)
    const safeStringFields = safeKeys.filter((key) => typeof record[key] === 'string')
    const providerError = readRecord(record.error)
    const providerErrorCode = readSafeLinqDiagnosticToken(
      providerError ?? record,
      ['code', 'type'],
    )
    const providerRequestId = readSafeLinqDiagnosticToken(record, ['request_id', 'trace_id'])
    return {
      ...buildLinqProviderErrorFieldDiagnostics(providerError ?? record),
      ...(providerErrorCode ? { providerErrorCode } : {}),
      ...(providerRequestId ? { providerRequestId } : {}),
      responseBodyKind: 'json_object',
      responseBodyKeyCount: keys.length,
      ...(safeKeys.length > 0 ? { responseBodyKeySummary: safeKeys.join(',') } : {}),
      responseBodyKeys: safeKeys,
      responseBodySha256: hashLinqDiagnosticBody(serialized),
      responseBodyStringFieldCount:
        keys.filter((key) => typeof record[key] === 'string').length,
      ...(safeStringFields.length > 0
        ? { responseBodyStringFieldSummary: safeStringFields.join(',') }
        : {}),
      responseBodyStringFields: safeStringFields,
      responseBodyTextLength: serialized.length,
    }
  }

  return {
    responseBodyKind: `json_${typeof payload}`,
    responseBodySha256: hashLinqDiagnosticBody(serialized),
    responseBodyTextLength: serialized.length,
  }
}

// These are lexical hints, not a claim that the provider identified the failing
// field. Emit only fixed schema names, never provider prose or request values.
function buildLinqProviderErrorFieldDiagnostics(
  error: Record<string, unknown>,
): Partial<LinqSafeRequestDetails> {
  const message = readStringField(error, 'message')
  if (message === null) {
    return {}
  }
  const words = new Set(message.toLowerCase().match(/[a-z_]+/gu))
  const fields = [
    'url', 'attachment_id', 'parts', 'reply_to', 'message_id', 'part_index',
    'idempotency_key', 'content_type', 'size_bytes', 'filename', 'preferred_service',
    'from', 'to', 'text_decorations', 'effect', 'app_id',
  ].filter((field) => words.has(field))
  return {
    providerErrorFieldHints: fields.join(',') || 'none',
    providerErrorReasonHints: buildLinqProviderErrorReasonHints(message),
    providerErrorMediaTypeHints: LINQ_DIAGNOSTIC_MEDIA_FORMATS
      .filter((format) => words.has(format)).join(',') || 'none',
    providerErrorMessageLength: message.length,
  }
}

// Deliberately lexical hints, never a retry decision or a claimed root cause.
// Unknown prose stays unknown instead of entering logs through redaction guesses.
function buildLinqProviderErrorReasonHints(message: string): string {
  const patterns: ReadonlyArray<readonly [string, RegExp]> = [
    ['invalid', /\binvalid\b/iu],
    ['unsupported', /\b(?:unsupported|not supported)\b/iu],
    ['not_allowed', /\b(?:not allowed|not permitted|disallowed)\b/iu],
    ['missing_required', /\b(?:missing|required)\b/iu],
    ['not_found', /\b(?:not found|does not exist)\b/iu],
    ['expired', /\bexpired\b/iu],
    ['too_large', /\b(?:too large|too long|exceeds?|maximum)\b/iu],
    ['too_small', /\b(?:too small|too short|minimum)\b/iu],
    ['download', /\b(?:download|fetch)(?:ing|ed)?\b/iu],
    ['timeout', /\b(?:timeout|timed out)\b/iu],
    ['type_mismatch', /\b(?:mismatch|does not match)\b/iu],
    ['uuid', /\buuid\b/iu],
    ['https', /\bhttps\b/iu],
    ['empty', /\bempty\b/iu],
  ]
  return patterns.filter(([, pattern]) => pattern.test(message))
    .map(([hint]) => hint).join(',') || 'unknown'
}

function hashLinqDiagnosticBody(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function readSafeLinqDiagnosticToken(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = readStringField(record, key)?.trim() ?? ''
    if (/^[A-Za-z0-9_.:-]{1,120}$/u.test(value)) {
      return value
    }
    const numericValue = record[key]
    if (typeof numericValue === 'number' && Number.isSafeInteger(numericValue)) {
      return String(numericValue)
    }
  }
  return null
}

function resolveLinqReactionType(
  reaction: AssistantMessageReaction,
): MessageAddReactionParams['type'] {
  switch (reaction) {
    case 'heart':
      return 'love'
    case 'thumbs_up':
      return 'like'
    case 'laugh':
      return 'laugh'
  }
}

function createLinqRequestError(input: {
  details: LinqSafeRequestDetails
  error: unknown
  requestOrigin: string | null
  method: LinqHttpMethod
  path: string
  timedOut: boolean
  timeoutMs: number
  retryable: boolean
}): VaultCliError {
  const transportErrorDiagnostics = buildLinqTransportErrorDiagnostics(input.error)
  const attachmentReservationMayHaveSucceeded =
    readRecord(input.error)?.linqAttachmentReservationMayHaveSucceeded === true
  const retryable = attachmentReservationMayHaveSucceeded
    ? false
    : input.retryable
  const baseMessage = input.timedOut
    ? `Linq request ${input.method} ${input.path} timed out after ${input.timeoutMs}ms.`
    : `Linq request ${input.method} ${input.path} failed before a response was returned.`

  const error = new VaultCliError(
    'LINQ_API_REQUEST_FAILED',
    baseMessage,
    {
      ...input.details,
      ...transportErrorDiagnostics,
      failureStage: 'transport',
      method: input.method,
      path: input.path,
      ...(input.requestOrigin ? { requestOrigin: input.requestOrigin } : {}),
      retryable,
      timeoutMs: input.timeoutMs,
      timedOut: input.timedOut,
    },
  )

  return attachmentReservationMayHaveSucceeded
    ? Object.assign(error, {
        linqAttachmentReservationMayHaveSucceeded: true as const,
      })
    : error
}

function readPreProviderLinqRequestError(error: unknown): Error | null {
  return error instanceof Error
    && 'deliveryMayHaveSucceeded' in error
    && error.deliveryMayHaveSucceeded === false
    ? error
    : null
}

function buildLinqTransportErrorDiagnostics(
  error: unknown,
): Partial<LinqSafeRequestDetails> {
  const messages = readTransportErrorMessages(error)
  const joinedMessages = messages.join(' <- ')
  const errorName = readSafeLinqTransportErrorName(error)
  return {
    ...(messages.length > 0
      ? {
          transportErrorCauseCount: messages.length,
          transportErrorPresent: true,
          transportErrorTextLength: joinedMessages.length,
        }
      : {
          transportErrorPresent: true,
        }),
    ...(errorName ? { transportErrorName: errorName } : {}),
  }
}

function isSafeLinqResponseBodyKey(key: string): boolean {
  return LINQ_SAFE_RESPONSE_BODY_KEYS.has(key)
}

function classifyLinqFailureKind(payload: unknown): LinqFailureKind | null {
  const record = readRecord(payload)
  if (!record) {
    return null
  }

  const code = readLinqResponseStringField(record, 'code')
  if (code && LINQ_CHAT_NOT_FOUND_CODES.has(code)) {
    return 'chat_not_found'
  }

  const message =
    readLinqResponseStringField(record, 'message') ??
    readLinqResponseStringField(record, 'error') ??
    readLinqResponseStringField(record, 'detail')
  return message && LINQ_CHAT_NOT_FOUND_MESSAGES.has(message)
    ? 'chat_not_found'
    : null
}

function readLinqResponseStringField(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key]
  return typeof value === 'string' ? value : null
}

function isRetryableLinqRequestError(error: unknown): error is VaultCliError {
  return (
    error instanceof VaultCliError &&
    error.code === 'LINQ_API_REQUEST_FAILED' &&
    error.context?.retryable === true
  )
}

function isLinqNotFoundError(error: unknown): error is VaultCliError {
  return (
    error instanceof VaultCliError &&
    error.code === 'LINQ_API_REQUEST_FAILED' &&
    error.context?.status === 404
  )
}

function shouldRetryLinqHttpStatus(
  method: LinqHttpMethod,
  status: number,
  allowDeleteRetries = false,
  hasIdempotencyKey = false,
  allowRateLimitRetries = true,
): boolean {
  if (status === 429) {
    return allowRateLimitRetries && (method !== 'DELETE' || allowDeleteRetries)
  }

  return (
    (
      method === 'GET' ||
      method === 'PUT' ||
      (method === 'POST' && hasIdempotencyKey) ||
      (method === 'DELETE' && allowDeleteRetries)
    ) &&
    (status === 408 || status >= 500)
  )
}

function parseLinqAttachmentUploadResponse(
  value: unknown,
  status: number,
): CreateLinqAttachmentUploadResult {
  const record = readRecord(value)
  const attachmentId = normalizeNullableString(readStringField(record, 'attachment_id'))
  const rawUploadUrl = normalizeNullableString(readStringField(record, 'upload_url'))
  const expiresAt = normalizeNullableString(readStringField(record, 'expires_at'))
  const downloadUrl = normalizeNullableString(readStringField(record, 'download_url'))
  const httpMethod = normalizeNullableString(readStringField(record, 'http_method'))
  const rawRequiredHeaders = readStringRecord(record?.required_headers)

  if (!attachmentId || !rawUploadUrl || !expiresAt || !rawRequiredHeaders) {
    throw createLinqAttachmentReservationResponseError({
      message: 'Linq attachment upload response was missing required fields.',
      payload: value,
      status,
    })
  }
  if (httpMethod && httpMethod.toUpperCase() !== 'PUT') {
    throw createLinqAttachmentReservationResponseError({
      message: 'Linq attachment upload response returned an unsupported upload method.',
      payload: value,
      status,
    })
  }

  let requiredHeaders: Record<string, string>
  try {
    requiredHeaders = normalizeLinqRequiredHeaders(rawRequiredHeaders)
  } catch (error) {
    throw createLinqAttachmentReservationResponseError({
      message: error instanceof VaultCliError
        ? error.message
        : 'Linq attachment upload response returned invalid upload headers.',
      payload: value,
      status,
    })
  }

  let uploadUrl: string
  try {
    uploadUrl = normalizeLinqAttachmentUploadUrl(rawUploadUrl)
  } catch (error) {
    throw createLinqAttachmentReservationResponseError({
      message: error instanceof VaultCliError
        ? error.message
        : 'Linq attachment upload response returned an invalid upload URL.',
      payload: value,
      status,
    })
  }

  return {
    attachmentId,
    downloadUrl,
    expiresAt,
    requiredHeaders,
    uploadUrl,
  }
}

function createLinqAttachmentReservationResponseError(input: {
  message: string
  payload?: unknown
  responseBodyKind?: string
  status: number
}): VaultCliError & {
  deliveryMayHaveSucceeded: true
  retryable: false
} {
  return Object.assign(new VaultCliError(
    'LINQ_API_REQUEST_FAILED',
    input.message,
    {
      ...(input.responseBodyKind
        ? { responseBodyKind: input.responseBodyKind }
        : buildLinqErrorResponseDiagnostics(input.payload, null)),
      failureStage: 'http',
      method: 'POST',
      operation: 'create_attachment_upload',
      path: '/attachments',
      provider: 'linq',
      retryable: false,
      status: input.status,
    },
  ), {
    deliveryMayHaveSucceeded: true as const,
    retryable: false as const,
  })
}

function normalizeLinqAttachmentUploadUrl(value: string): string {
  let parsed: URL
  try {
    parsed = new URL(normalizeRequiredString(value, 'attachment upload url'))
  } catch {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'Linq attachment upload URL must be a valid HTTPS URL.',
    )
  }

  if (parsed.protocol !== 'https:') {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'Linq attachment upload URL must use HTTPS.',
    )
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'Linq attachment upload URL must not include credentials or fragments.',
    )
  }
  if (!isPublicLinqAttachmentUploadHost(parsed.hostname)) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'Linq attachment upload URL must use a public host.',
    )
  }

  return parsed.toString()
}

function isPublicLinqAttachmentUploadHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/u, '')
  if (
    !normalized ||
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local')
  ) {
    return false
  }

  const ipLiteral = normalized.startsWith('[') && normalized.endsWith(']')
    ? normalized.slice(1, -1)
    : normalized
  return isIP(ipLiteral) === 0
}

function parseLinqVoiceMemoResponse(input: {
  attachmentId: string
  chatId: string
  response: ChatSendVoicememoResponse
}): SendLinqVoiceMemoResult {
  const voiceMemoRecord = readRecord(input.response.voice_memo)
  const nestedVoiceMemo = readRecord(voiceMemoRecord?.voice_memo)
  const chatRecord = readRecord(voiceMemoRecord?.chat)
  const rawDuration = nestedVoiceMemo?.duration_ms
  const voiceMemoDurationMs = typeof rawDuration === 'number'
    && Number.isFinite(rawDuration) && rawDuration >= 0
    ? rawDuration
    : null
  if (voiceMemoDurationMs === 0) {
    // The send is already accepted. Throwing here could duplicate the memo.
    console.warn('Linq accepted a voice memo with zero duration.', {
      provider: 'linq',
      operation: 'send_voice_memo',
      durationMs: 0,
    })
  }
  return {
    providerMessageId: normalizeNullableString(readStringField(voiceMemoRecord, 'id')),
    providerThreadId:
      normalizeNullableString(readStringField(chatRecord, 'id')) ?? input.chatId,
    target: input.chatId,
    voiceMemoAttachmentId:
      normalizeNullableString(readStringField(nestedVoiceMemo, 'id')) ??
      input.attachmentId,
    voiceMemoDurationMs,
    voiceMemoUrl: normalizeNullableString(readStringField(nestedVoiceMemo, 'url')),
  }
}

function normalizeLinqAttachmentSizeBytes(value: number): number {
  const normalized = Math.trunc(value)
  if (!Number.isSafeInteger(normalized) || normalized < 1 || normalized > 100 * 1024 * 1024) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'Linq attachment size must be a positive integer no larger than 100MB.',
    )
  }

  return normalized
}

function normalizeLinqAttachmentBytes(value: Uint8Array): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength === 0) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'Linq attachment upload bytes must be a non-empty Uint8Array.',
    )
  }

  return value
}

function copyUint8ArrayToArrayBuffer(value: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(value.byteLength)
  new Uint8Array(buffer).set(value)
  return buffer
}

function normalizeLinqRequiredHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const normalizedKey = normalizeNullableString(key)
    const normalizedValue = normalizeNullableString(value)
    if (!normalizedKey || normalizedValue === null) {
      continue
    }
    normalized[normalizedKey] = normalizedValue
  }

  if (Object.keys(normalized).length === 0) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'Linq attachment upload requires presigned upload headers.',
    )
  }

  return normalized
}

function shouldRetryLinqTransportFailure(
  method: LinqHttpMethod,
  allowDeleteRetries = false,
  hasIdempotencyKey = false,
): boolean {
  return method === 'GET' ||
    method === 'PUT' ||
    (method === 'POST' && hasIdempotencyKey) ||
    (method === 'DELETE' && allowDeleteRetries)
}

async function waitForLinqRetryDelay(
  attempt: number,
  signal?: AbortSignal,
  headers?: ResponseHeadersLike | null,
): Promise<void> {
  await waitForRetryDelay({
    attempt,
    headers,
    retryDelaysMs: LINQ_HTTP_RETRY_DELAYS_MS,
    signal,
  })
}

function sanitizeLinqPathForDiagnostics(path: string): string {
  return normalizeRequiredString(path, 'path')
    .replace(/\/chats\/[^/]+/gu, '/chats/[chat]')
    .replace(/\/messages\/[^/]+/gu, '/messages/[message]')
}

function readRequestOrigin(value: string): string | null {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

function readTransportErrorMessages(error: unknown): string[] {
  const seenMessages = new Set<string>()
  const messages: string[] = []
  let current: unknown = error
  let depth = 0

  while (current !== null && current !== undefined && depth < 4) {
    const message = normalizeNullableString(errorMessage(current))
    if (message && !seenMessages.has(message)) {
      seenMessages.add(message)
      messages.push(message)
    }

    if (typeof current !== 'object' || current === null || !('cause' in current)) {
      break
    }

    current = (current as { cause?: unknown }).cause
    depth += 1
  }

  return messages
}

function readSafeLinqTransportErrorName(error: unknown): string | null {
  if (!(error instanceof Error)) {
    return null
  }

  return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(error.name) ? error.name : null
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function readStringRecord(value: unknown): Record<string, string> | null {
  const record = readRecord(value)
  if (!record) {
    return null
  }

  const strings: Record<string, string> = {}
  for (const [key, rawValue] of Object.entries(record)) {
    if (typeof rawValue !== 'string') {
      return null
    }
    strings[key] = rawValue
  }
  return strings
}

function readStringField(
  record: Record<string, unknown> | null | undefined,
  key: string,
): string | null {
  const value = record?.[key]
  return typeof value === 'string' ? value : null
}

function summarizeLinqJsonObjectShape(value: Record<string, unknown>): string {
  const topLevelKeys = Object.keys(value).sort()
  const message = readRecord(value.message)
  if (!message) {
    return `object:${topLevelKeys.join(',')}`
  }

  return [
    `object:${topLevelKeys.join(',')}`,
    `message:${Object.keys(message).sort().join(',')}`,
  ].join('|')
}

function normalizeLinqBaseUrl(value: string): string {
  return normalizeRequiredString(value, 'base url').replace(/\/+$/u, '')
}

function buildLinqRequestUrl(baseUrl: string, path: string): string {
  const url = new URL(normalizeLinqBaseUrl(baseUrl))
  const basePathname = url.pathname.replace(/\/+$/u, '')
  const requestPathname = normalizeRequiredString(path, 'path').replace(/^\/+/u, '')

  url.pathname = `${basePathname}/${requestPathname}`
  url.search = ''
  url.hash = ''

  return url.toString()
}

function normalizeRequiredString(value: string | null | undefined, label: string): string {
  const normalized = normalizeNullableString(value)
  if (!normalized) {
    throw new VaultCliError('LINQ_INVALID_INPUT', `Linq ${label} must be a non-empty string.`)
  }

  return normalized
}

function buildLinqRichLinkMessageBody(input: {
  idempotencyKey?: string | null
  linkUrl: string
  replyToMessageId?: string | null
}): MessageSendParams {
  const idempotencyKey = normalizeNullableString(input.idempotencyKey)
  const replyToMessageId = normalizeNullableString(input.replyToMessageId)
  const message: MessageSendParams['message'] = {
    parts: [{
      type: 'link',
      value: normalizeRequiredString(input.linkUrl, 'rich link url'),
    }],
  }
  if (idempotencyKey) {
    message.idempotency_key = buildLinqProviderIdempotencyKey(idempotencyKey)
  }
  if (replyToMessageId) {
    message.reply_to = { message_id: replyToMessageId }
  }
  return { message }
}

function buildLinqRichLinkIdempotencyKey(value: string | null | undefined): string | null {
  const idempotencyKey = normalizeNullableString(value)
  return idempotencyKey ? `${idempotencyKey}:link` : null
}

function buildLinqRichLinkFallbackIdempotencyKey(
  value: string | null | undefined,
): string | null {
  const idempotencyKey = normalizeNullableString(value)
  return idempotencyKey ? `${idempotencyKey}:fallback` : null
}

function buildLinqMessageBody(input: {
  idempotencyKey?: string | null
  media?: readonly LinqMessageMediaInput[] | null
  message: string
  nativeReplyRequested?: true
  operation: 'create_chat' | 'send_message'
  replyToMessageId?: string | null
}): MessageSendParams {
  const idempotencyKey = normalizeNullableString(input.idempotencyKey)
  const replyToMessageId = input.nativeReplyRequested === true
    ? normalizeRequiredString(input.replyToMessageId, 'native reply target message id')
    : null
  const media = normalizeLinqMediaList(input.media ?? [])
  const normalizedMessage = normalizeNullableString(input.message)
  const textParts = normalizedMessage === null
    ? []
    : buildLinqTextPartsWithinLimits({
        message: normalizedMessage,
        operation: input.operation,
        requestAttachmentMediaPartCount:
          media.filter((part) => 'attachment_id' in part).length,
        requestMediaPartCount: media.length,
        requestPublicUrlMediaPartCount:
          media.filter((part) => 'url' in part).length,
      })
  const parts: MessageContent['parts'] = [...textParts, ...media]
  if (parts.length === 0) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'Linq messages must include text or media.',
    )
  }
  if (parts.length > LINQ_MAX_MESSAGE_PARTS) {
    throw new VaultCliError('LINQ_INVALID_INPUT', `Linq message must contain at most ${LINQ_MAX_MESSAGE_PARTS} parts.`)
  }

  const message: MessageSendParams['message'] = {
    parts,
  }
  if (idempotencyKey) {
    message.idempotency_key = buildLinqProviderIdempotencyKey(idempotencyKey)
  }
  if (replyToMessageId) {
    message.reply_to = { message_id: replyToMessageId }
  }
  return { message }
}

function buildLinqProviderIdempotencyKey(key: string): string {
  // Keep persisted authority metadata intact and preserve already-valid wire keys.
  // Hash the final key, including any rich-link or fallback sibling suffix.
  return key.length <= 255
    ? key
    : `linq-idempotency:sha256:${createHash('sha256').update(key).digest('hex')}`
}

export function assertLinqMessagePartsWithinLimits(input: {
  message: string
  operation: 'create_chat' | 'send_message'
  requestAttachmentMediaPartCount: number
  requestMediaPartCount: number
  requestPublicUrlMediaPartCount: number
}): void {
  const normalizedMessage = normalizeNullableString(input.message)
  if (normalizedMessage === null) {
    return
  }
  buildLinqTextPartsWithinLimits({
    ...input,
    message: normalizedMessage,
  })
}

function buildLinqTextPartsWithinLimits(input: {
  message: string
  operation: 'create_chat' | 'send_message'
  requestAttachmentMediaPartCount: number
  requestMediaPartCount: number
  requestPublicUrlMediaPartCount: number
}): TextPart[] {
  const renderedText = renderMarkdownMessageText(input.message)
  const textParts = splitLinqTextParts(renderedText)
  const requestMessagePartCount = input.requestMediaPartCount + textParts.length
  if (requestMessagePartCount > LINQ_MAX_MESSAGE_PARTS) {
    throw Object.assign(new VaultCliError(
      'LINQ_INVALID_INPUT',
      `Linq message must contain at most ${LINQ_MAX_MESSAGE_PARTS} parts.`,
      {
        failureStage: 'configuration',
        operation: input.operation,
        provider: 'linq',
        requestAttachmentMediaPartCount: input.requestAttachmentMediaPartCount,
        requestMediaPartCount: input.requestMediaPartCount,
        requestMessageLength: renderedText.text.length,
        requestMessagePartCount,
        requestPublicUrlMediaPartCount: input.requestPublicUrlMediaPartCount,
        requestTextPartCount: textParts.length,
        retryable: false,
      },
    ), {
      deliveryMayHaveSucceeded: false as const,
      retryable: false as const,
    })
  }

  return textParts
}

type LinqTextDecoration = NonNullable<TextPart['text_decorations']>[number]

function splitLinqTextParts(
  renderedText: ReturnType<typeof renderMarkdownMessageText>,
): TextPart[] {
  const parts: TextPart[] = []
  let rangeStart = 0

  while (rangeStart < renderedText.text.length) {
    let rangeEnd = Math.min(
      rangeStart + LINQ_MAX_TEXT_PART_LENGTH,
      renderedText.text.length,
    )
    if (
      rangeEnd < renderedText.text.length &&
      isHighSurrogate(renderedText.text.charCodeAt(rangeEnd - 1)) &&
      isLowSurrogate(renderedText.text.charCodeAt(rangeEnd))
    ) {
      rangeEnd -= 1
    }

    const decorations = renderedText.decorations
      .map((decoration): LinqTextDecoration | null => {
        const decorationStart = Math.max(decoration.range[0], rangeStart)
        const decorationEnd = Math.min(decoration.range[1], rangeEnd)
        return decorationEnd <= decorationStart
          ? null
          : {
              range: [
                decorationStart - rangeStart,
                decorationEnd - rangeStart,
              ],
              style: decoration.style,
            }
      })
      .filter((decoration): decoration is LinqTextDecoration =>
        decoration !== null
      )

    const part: TextPart = {
      type: 'text',
      value: renderedText.text.slice(rangeStart, rangeEnd),
    }
    if (decorations.length > 0) {
      part.text_decorations = decorations
    }
    parts.push(part)
    rangeStart = rangeEnd
  }

  return parts
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff
}

function normalizeLinqMediaList(
  values: readonly LinqMessageMediaInput[],
): MediaPart[] {
  const parts = values
    .map((value) => {
      if ('attachmentId' in value) {
        return {
          attachment_id: normalizeRequiredString(value.attachmentId, 'attachment id'),
          type: 'media' as const,
        }
      }

      return {
        type: 'media' as const,
        url: normalizeLinqHttpsUrl(value.url),
      }
    })
    .filter((value, index, array) => {
      const identity = 'attachment_id' in value
        ? `attachment:${value.attachment_id}`
        : `url:${value.url}`
      return array.findIndex((candidate) => (
        'attachment_id' in candidate
          ? `attachment:${candidate.attachment_id}`
          : `url:${candidate.url}`
      ) === identity) === index
    })

  if (parts.length > LINQ_MAX_MEDIA_PARTS) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      `Linq messages may contain at most ${LINQ_MAX_MEDIA_PARTS} media parts.`,
    )
  }

  return parts
}

function normalizeLinqSupportedContentType(value: string): SupportedContentType {
  const normalized = normalizeRequiredString(value, 'attachment content type').toLowerCase()
  if (isLinqSupportedContentType(normalized)) {
    return normalized
  }

  throw new VaultCliError(
    'LINQ_INVALID_INPUT',
    'Linq attachment content type is not supported by the Linq SDK contract.',
  )
}

function isLinqSupportedContentType(value: string): value is SupportedContentType {
  return LINQ_SUPPORTED_ATTACHMENT_CONTENT_TYPE_SET.has(value)
}

function normalizeLinqWebhookEventTypeList(values: readonly string[]): WebhookEventType[] {
  return normalizeLinqStringList(values, 'subscribed event').map((value) => {
    if (isLinqWebhookEventType(value)) {
      return value
    }

    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      'Linq subscribed event is not supported by the Linq SDK contract.',
    )
  })
}

function isLinqWebhookEventType(value: string): value is WebhookEventType {
  return LINQ_WEBHOOK_EVENT_TYPE_SET.has(value)
}

function normalizeLinqHttpsUrl(value: string): string {
  const normalized = normalizeRequiredString(value, 'media url')
  try {
    return normalizeAssistantResponseMediaUrl(normalized)
  } catch (error) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      error instanceof Error ? error.message.replace(/^Assistant response media/u, 'Linq media') : 'Linq media URLs must be valid public image URLs.',
    )
  }
}

function normalizeLinqStringList(
  values: readonly string[],
  label: string,
): string[] {
  const normalizedValues = values
    .map((value) => normalizeRequiredString(value, label))
    .filter((value, index, array) => array.indexOf(value) === index)

  if (normalizedValues.length === 0) {
    throw new VaultCliError(
      'LINQ_INVALID_INPUT',
      `Linq ${label} list must contain at least one non-empty value.`,
    )
  }

  return normalizedValues
}

function normalizeLinqOptionalStringList(values: readonly unknown[] | null | undefined): string[] {
  return (values ?? [])
    .map((value) => normalizeNullableString(typeof value === 'string' ? value : null))
    .filter((value): value is string => value !== null)
}
