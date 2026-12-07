import { readTestMurphDynamicToolRequest } from './support/codex-app-server.ts'
import { describe, expect, it, vi } from 'vitest'

import {
  executeMurphDynamicToolRequest,
  MURPH_CREATE_CLINICAL_RECORDS_CONNECT_LINK_TOOL,
  MURPH_SEARCH_CLINICAL_RECORDS_DIRECTORY_TOOL,
  resolveMurphDynamicTools,
} from '../src/assistant-codex/dynamic-tools.js'
import {
  createAssistantHostedDeviceActivityRequestKey,
  createAssistantHostedScheduledRequestKey,
  type AssistantHostedToolContext,
  type AssistantHostedUserActionScope,
} from '../src/assistant/hosted-tool-context.js'

const CONNECT_URL =
  `https://app.example.test/records/connect#clinicalRecordsIntent=cr_${'a'.repeat(32)}`

describe('assistant Clinical Records connect-link tool', () => {
  it('is default-off and accepts only an empty object', () => {
    expect(resolveMurphDynamicTools({ clinicalRecordsConnectLinkAvailable: true }))
      .toContain(MURPH_CREATE_CLINICAL_RECORDS_CONNECT_LINK_TOOL)
    expect(resolveMurphDynamicTools({ clinicalRecordsConnectLinkAvailable: false }))
      .not.toContain(MURPH_CREATE_CLINICAL_RECORDS_CONNECT_LINK_TOOL)

    expect(readConnectLinkRequest({})).toEqual({
      kind: 'create-clinical-records-connect-link',
    })
    expect(readConnectLinkRequest({ memberId: 'member_other' })?.kind)
      .toBe('invalid-clinical-records-connect-link-arguments')
    expect(readConnectLinkRequest({ provider: 'epic' })?.kind)
      .toBe('invalid-clinical-records-connect-link-arguments')
  })

  it('creates a bound link from current user input and forwards cancellation', async () => {
    const controller = new AbortController()
    const createConnectLink = vi.fn(async () => ({
      connectUrl: CONNECT_URL,
      expiresAt: '2026-07-16T12:15:00.000Z',
      ok: true as const,
    }))
    const request = readConnectLinkRequest({})
    if (!request) {
      throw new Error('Expected a Clinical Records connect-link request.')
    }

    const result = await executeMurphDynamicToolRequest({
      abortSignal: controller.signal,
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createHostedToolContext({ createConnectLink }),
      nextUsageOrdinal: () => 0,
      progressDelivery: null,
      request,
    })

    expect(createConnectLink).toHaveBeenCalledWith({ signal: controller.signal })
    expect(result.rpcResult.success).toBe(true)
    expect(result.rpcResult.contentItems[0]?.text).toContain(CONNECT_URL)
    expect(result.rpcResult.contentItems[0]?.text).toContain(
      '2026-07-16T12:15:00.000Z',
    )
    expect(result.rpcResult.contentItems[0]?.text).not.toContain('"ok"')
  })

  it('rechecks private current-user authority at execution', async () => {
    const createConnectLink = vi.fn(async () => ({
      connectUrl: CONNECT_URL,
      expiresAt: '2026-07-16T12:15:00.000Z',
      ok: true as const,
    }))
    const request = readConnectLinkRequest({})
    if (!request) {
      throw new Error('Expected a Clinical Records connect-link request.')
    }

    for (const userActionScope of [
      null,
      createUserActionScope('group'),
      { ...createUserActionScope('direct'), acceptedInputIds: [] },
    ] as const) {
      const result = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createHostedToolContext({
          createConnectLink,
          userActionScope,
        }),
        nextUsageOrdinal: () => 0,
        progressDelivery: null,
        request,
      })
      expect(result.rpcResult.success).toBe(false)
      expect(result.rpcResult.contentItems[0]?.text).toContain(
        'current user input in a private conversation',
      )
    }
    expect(createConnectLink).not.toHaveBeenCalled()
  })

  it('pins the canonical scheduled link key byte for byte', () => {
    expect(createAssistantHostedScheduledRequestKey({
      operation: 'clinical-records-connect-link',
      origin: {
        automationId: 'automation_scheduled_tools',
        kind: 'automation_occurrence',
        occurrenceAt: '2026-08-06T14:30:00.000Z',
      },
    })).toBe(
      'scheduled_e47fb06c6715bc52a2903c50a82cf4b59f34f5bde5657173c8c3231430c4497e',
    )
  })

  it('keys a private device-activity link on its wearable event', async () => {
    const createConnectLink = vi.fn(async () => ({
      connectUrl: CONNECT_URL,
      expiresAt: '2026-07-16T12:15:00.000Z',
      ok: true as const,
    }))
    const request = readConnectLinkRequest({})
    if (!request) {
      throw new Error('Expected a Clinical Records connect-link request.')
    }
    const occurrence = {
      occurrenceKey: 'a'.repeat(40),
      parentAutomationId: 'automation_sync_listener',
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: {
        ...createHostedToolContext({ createConnectLink, userActionScope: null }),
        currentConversationScope: () => 'direct',
        currentDeviceActivityOccurrence: () => occurrence,
      },
      nextUsageOrdinal: () => 0,
      progressDelivery: null,
      request,
    })

    expect(result.rpcResult.success).toBe(true)
    const requestKey = createAssistantHostedDeviceActivityRequestKey({
      occurrence,
      operation: 'clinical-records-connect-link',
    })
    expect(requestKey).toMatch(/^scheduled_[a-f0-9]{64}$/u)
    expect(createConnectLink).toHaveBeenCalledWith({ requestKey, signal: null })
    expect(createAssistantHostedDeviceActivityRequestKey({
      occurrence: { ...occurrence, occurrenceKey: 'b'.repeat(40) },
      operation: 'clinical-records-connect-link',
    })).not.toBe(requestKey)
  })

  it('rejects a device-activity occurrence without a private audience', async () => {
    const createConnectLink = vi.fn()
    const request = readConnectLinkRequest({})
    if (!request) {
      throw new Error('Expected a Clinical Records connect-link request.')
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: {
        ...createHostedToolContext({ createConnectLink, userActionScope: null }),
        currentConversationScope: () => 'group',
        currentDeviceActivityOccurrence: () => ({
          occurrenceKey: 'a'.repeat(40),
          parentAutomationId: 'automation_sync_listener',
        }),
      },
      nextUsageOrdinal: () => 0,
      progressDelivery: null,
      request,
    })

    expect(result.rpcResult.success).toBe(false)
    expect(createConnectLink).not.toHaveBeenCalled()
  })

  it('keeps transport failures private', async () => {
    const sensitiveFailure = 'database failure for private member record'
    const request = readConnectLinkRequest({})
    if (!request) {
      throw new Error('Expected a Clinical Records connect-link request.')
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createHostedToolContext({
        createConnectLink: vi.fn(async () => {
          throw new Error(sensitiveFailure)
        }),
      }),
      nextUsageOrdinal: () => 0,
      progressDelivery: null,
      request,
    })

    expect(result.rpcResult.success).toBe(false)
    expect(result.rpcResult.contentItems[0]?.text).toBe(
      'Clinical Records connection link could not be created',
    )
    expect(result.rpcResult.contentItems[0]?.text).not.toContain(sensitiveFailure)
  })
})

describe('assistant Clinical Records directory search tool', () => {
  const CONNECT_URL = 'https://www.withmurph.ai/connect/medical-records?provider=epic-lakeview'

  it('is offered with the connect link and takes one bounded query', () => {
    expect(resolveMurphDynamicTools({ clinicalRecordsConnectLinkAvailable: true }))
      .toContain(MURPH_SEARCH_CLINICAL_RECORDS_DIRECTORY_TOOL)
    expect(resolveMurphDynamicTools({ clinicalRecordsConnectLinkAvailable: false }))
      .not.toContain(MURPH_SEARCH_CLINICAL_RECORDS_DIRECTORY_TOOL)

    expect(readDirectorySearchRequest({ query: '  Lakeview  ' })).toEqual({
      kind: 'search-clinical-records-directory',
      query: 'Lakeview',
    })
    for (const args of [{}, { query: 'L' }, { query: 'x'.repeat(121) }, { query: 'Lakeview', memberId: 'member_other' }]) {
      expect(readDirectorySearchRequest(args)?.kind).toBe('invalid-clinical-records-directory-search-arguments')
    }
  })

  it('returns the matches it finds and forwards cancellation', async () => {
    const controller = new AbortController()
    const matches = [
      { kind: 'hospital' as const, name: 'Lakeview Health', place: 'Fairmont, OR', connectUrl: CONNECT_URL },
      { kind: 'doctor' as const, name: 'Rowan Ashby', specialty: 'Pediatrics', place: 'Fairmont, OR' },
    ]
    const searchDirectory = vi.fn(async () => ({ matches, ok: true as const }))
    const request = readDirectorySearchRequest({ query: 'Lakeview' })
    if (request?.kind !== 'search-clinical-records-directory') throw new Error('Expected a directory search request.')

    const result = await executeMurphDynamicToolRequest({
      abortSignal: controller.signal,
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createHostedToolContext({ createConnectLink: vi.fn(), searchDirectory }),
      nextUsageOrdinal: () => 0,
      progressDelivery: null,
      request,
    })

    expect(searchDirectory).toHaveBeenCalledWith({ query: 'Lakeview' }, { signal: controller.signal })
    expect(result.rpcResult.success).toBe(true)
    expect(JSON.parse(result.rpcResult.contentItems[0]!.text)).toEqual({ matches })
  })

  it('fails closed without transport and hides transport errors', async () => {
    const request = readDirectorySearchRequest({ query: 'Lakeview' })
    if (request?.kind !== 'search-clinical-records-directory') throw new Error('Expected a directory search request.')
    const run = (clinicalRecordsConnectLinkTool: AssistantHostedToolContext['clinicalRecordsConnectLinkTool']) =>
      executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: { ...createHostedToolContext({ createConnectLink: vi.fn() }), clinicalRecordsConnectLinkTool },
        nextUsageOrdinal: () => 0,
        progressDelivery: null,
        request,
      })

    const missing = await run(null)
    expect(missing.rpcResult.success).toBe(false)
    expect(missing.rpcResult.contentItems[0]?.text).toBe('Clinical Records connection links are unavailable without hosted transport')

    const failed = await run({
      createConnectLink: vi.fn(),
      searchDirectory: vi.fn(async () => { throw new Error('upstream said Lakeview 500') }),
    })
    expect(failed.rpcResult.success).toBe(false)
    expect(failed.rpcResult.contentItems[0]?.text).toBe('the medical records directory search failed')
  })
})

function readDirectorySearchRequest(args: unknown) {
  return readTestMurphDynamicToolRequest({
    method: 'item/tool/call',
    params: { arguments: args, namespace: 'murph', tool: 'search_clinical_records_directory' },
  })
}

function readConnectLinkRequest(args: unknown) {
  return readTestMurphDynamicToolRequest({
    method: 'item/tool/call',
    params: {
      arguments: args,
      namespace: 'murph',
      tool: 'create_clinical_records_connect_link',
    },
  })
}

function createHostedToolContext(input: {
  createConnectLink: NonNullable<
    AssistantHostedToolContext['clinicalRecordsConnectLinkTool']
  >['createConnectLink']
  searchDirectory?: NonNullable<
    AssistantHostedToolContext['clinicalRecordsConnectLinkTool']
  >['searchDirectory']
  userActionScope?: AssistantHostedUserActionScope | null
}): AssistantHostedToolContext {
  return {
    clinicalRecordsConnectLinkTool: {
      createConnectLink: input.createConnectLink,
      searchDirectory: input.searchDirectory ?? vi.fn(),
    },
    computerToolsAvailable: false,
    currentHostedDeliveryContext: () => null,
    currentHostedMailboxItemIds: () => [],
    currentUserActionScope: () =>
      input.userActionScope === undefined
        ? createUserActionScope('direct')
        : input.userActionScope,
    sendVaultFile: vi.fn(async () => {
      throw new Error('Vault-file sending is unavailable for this turn.')
    }),
    vaultFileSendAvailable: false,
  }
}

function createUserActionScope(
  conversationScope: AssistantHostedUserActionScope['conversationScope'],
): AssistantHostedUserActionScope {
  return {
    acceptedInputIds: ['ain_current_user'],
    conversationId: 'conversation_current_user',
    conversationScope,
    inboundMailboxItemIds: ['mailbox_current_user'],
    originSessionId: 'session_current_user',
    recipientKey: 'recipient_current_user',
  }
}
