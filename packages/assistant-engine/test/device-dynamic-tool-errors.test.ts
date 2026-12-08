import { describe, expect, it, vi } from 'vitest'

import { VaultCliError } from '@murphai/operator-config/vault-cli-errors'
import { executeDeviceDynamicTool, MURPH_DEVICE_TOOL, readDeviceDynamicToolRequest } from '../src/assistant-codex/dynamic-tools/device.js'
import { buildToolCallValidationFeedback } from '../src/assistant/tool-validation-feedback.js'

function readToolError(result: Awaited<ReturnType<typeof executeDeviceDynamicTool>>) {
  const text = result.rpcResult.contentItems[0]?.text ?? ''
  return {
    parsed: JSON.parse(text) as {
      error: {
        code: string
        hint: string
        message: string
        retryable: boolean
        stage: string
      }
    },
    text,
  }
}

const PRIVATE_HOSTED_DEVICE_SENTINEL = 'private-hosted-device-response'
const NO_DATA_OUTREACH_EFFECT_ONCE_HINT =
  'Do not retry this request. Wait for a fresh private member instruction before another no-data outreach change.'

function createHostedWebControlPlaneResponseError(input: {
  code: string
  contextStatus?: number
  retryable?: boolean
  status: number
  statusCode?: number
}) {
  return {
    body: { private: PRIVATE_HOSTED_DEVICE_SENTINEL },
    code: input.code,
    context: {
      requestId: PRIVATE_HOSTED_DEVICE_SENTINEL,
      ...(input.retryable === undefined ? {} : { retryable: input.retryable }),
      status: input.contextStatus ?? input.status,
      statusCode: input.contextStatus ?? input.status,
    },
    detail: PRIVATE_HOSTED_DEVICE_SENTINEL,
    forwardedFromWeb: true,
    message: PRIVATE_HOSTED_DEVICE_SENTINEL,
    name: 'HostedWebControlPlaneResponseError',
    requestId: PRIVATE_HOSTED_DEVICE_SENTINEL,
    retryable: input.retryable,
    status: input.status,
    statusCode: input.statusCode ?? input.status,
  }
}

async function executeDeviceFailure(
  error: unknown,
  action: 'connect' | 'list_accounts' | 'reconcile',
) {
  const request = action === 'connect'
    ? { action: 'connect' as const, provider: 'synthetic-provider' }
    : action === 'reconcile'
      ? { accountId: 'synthetic-account', action: 'reconcile' as const }
      : { action: 'list_accounts' as const }

  return await executeDeviceDynamicTool({
    deviceTool: {
      request: vi.fn(async () => {
        throw error
      }),
    },
    request: { kind: 'device', request },
  })
}

describe('hosted device dynamic tool recovery', () => {
  it('exposes only account management and companion contact operations', () => {
    type Variant = { oneOf?: Variant[]; properties?: { action: { const: string } } }
    const collectActions = (variant: Variant): string[] => variant.oneOf
      ? variant.oneOf.flatMap(collectActions)
      : [variant.properties!.action.const]
    const schema: Variant = JSON.parse(JSON.stringify(MURPH_DEVICE_TOOL.inputSchema))
    expect([...new Set(collectActions(schema))].sort()).toEqual([
      'companion_status', 'configure_no_data_outreach', 'connect', 'disconnect', 'list_accounts', 'reconcile',
    ])
    expect(readDeviceDynamicToolRequest({ tool: 'device', arguments: { action: 'vibrate' } })?.kind)
      .toBe('invalid-device-arguments')
  })

  it('exposes only source delivery facts and omits empty/null account and filter values while preserving non-null ones', async () => {
    const account = { accountId: 'synthetic-account', displayName: null,
      lastErrorCode: null, lastSyncCompletedAt: null, provider: 'junction', status: 'active' as const }
    const populated = { accountId: 'synthetic-account-2', displayName: 'Oura Ring',
      lastErrorCode: 'REAUTH_REQUIRED', lastSyncCompletedAt: '2030-01-08T10:00:00.000Z', provider: 'oura', status: 'reauthorization_required' as const }
    const result = await executeDeviceDynamicTool({
      deviceTool: { request: async () => ({ action: 'list_accounts', provider: null, sourceProvider: null,
        accounts: [account, { ...account, sources: [] }, { ...account, sources: [{
          sourceProvider: 'google_health', status: 'connected',
          firstSeenAt: '2030-01-08T12:00:00.000Z', lastDataAt: null,
        }, {
          sourceProvider: 'fitbit', status: 'connected',
          firstSeenAt: '2030-01-01T00:00:00.000Z', lastDataAt: '2030-01-02T00:00:00.000Z',
        }] }, populated],
      }) },
      request: { kind: 'device', request: { action: 'list_accounts' } },
    })
    expect(result.rpcResult.success).toBe(true)
    const payload = JSON.parse(result.rpcResult.contentItems[0]!.text!)
    const compactAccount = { accountId: 'synthetic-account', provider: 'junction', status: 'active' }
    expect(payload).toEqual({ accounts: [compactAccount, compactAccount, { ...compactAccount, sources: [{
      sourceProvider: 'google_health', status: 'connected', firstSeenAt: '2030-01-08T12:00:00.000Z',
    }, {
      sourceProvider: 'fitbit', status: 'connected', firstSeenAt: '2030-01-01T00:00:00.000Z',
      lastDataAt: '2030-01-02T00:00:00.000Z',
    }] }, populated] })
    const filtered = await executeDeviceDynamicTool({
      deviceTool: { request: async () => ({ action: 'list_accounts', provider: 'junction', sourceProvider: 'fitbit', accounts: [] }) },
      request: { kind: 'device', request: { action: 'list_accounts', provider: 'junction', sourceProvider: 'fitbit' } },
    })
    expect(JSON.parse(filtered.rpcResult.contentItems[0]!.text!)).toEqual({ accounts: [], provider: 'junction', sourceProvider: 'fitbit' })
    expect(MURPH_DEVICE_TOOL.description).toContain('Pass a sourceProvider from list_accounts')
    expect(MURPH_DEVICE_TOOL.description).not.toContain('garmin, apple_health_kit, or whoop_v2')
    expect(MURPH_DEVICE_TOOL.description).toContain('history may still be importing')
    expect(MURPH_DEVICE_TOOL.description).toContain('Missing data does not show that a source is disconnected')
  })

  it('returns only the called action\'s argument issues', async () => {
    const feedback = async (args: unknown) => {
      const request = readDeviceDynamicToolRequest({ tool: 'device', arguments: args })
      if (request?.kind !== 'invalid-device-arguments') throw new Error('Expected rejected device arguments')
      return JSON.parse(buildToolCallValidationFeedback(request.validationDigest, 'invalid_device_arguments'))
    }
    // A discriminated union reports the called branch only, without Zod's
    // restated messages; an unknown action lists the valid actions once.
    expect(await feedback({ action: 'connect' })).toEqual({ error: 'invalid_device_arguments',
      validationIssues: [{ expected: 'string', code: 'invalid_type', path: ['provider'] }] })
    expect(await feedback({ action: 'configure_no_data_outreach', mode: 'after_days', sourceProvider: 'garmin' }))
      .toEqual({ error: 'invalid_device_arguments',
        validationIssues: [{ expected: 'number', code: 'invalid_type', path: ['afterDays'] }] })
    expect(await feedback({ action: 'vibrate' })).toEqual({ error: 'invalid_device_arguments',
      validationIssues: [{ code: 'invalid_union', note: 'No matching discriminator', discriminator: 'action',
        options: ['companion_status', 'list_accounts', 'connect', 'reconcile', 'disconnect', 'configure_no_data_outreach'],
        path: ['action'] }] })
  })

  it.each(['disconnected', 'already_disconnected', 'not_finished'] as const)(
    'passes through a private disconnect and reports %s',
    async (status) => {
      const request = readDeviceDynamicToolRequest({
        tool: 'device', arguments: { action: 'disconnect', accountId: 'account_maya' },
      })
      if (request?.kind !== 'device') throw new Error('Expected device disconnect.')
      const deviceTool = { request: vi.fn(async () => ({ action: 'disconnect' as const, status })) }
      const denied = await executeDeviceDynamicTool({ deviceTool, request })
      expect(denied.rpcResult.success).toBe(false)
      expect(deviceTool.request).not.toHaveBeenCalled()

      const acceptedInputAuthority = { assistantInputId: 'synthetic-private-input' }
      const response = await executeDeviceDynamicTool({ acceptedInputAuthority, deviceTool, request })
      expect(deviceTool.request).toHaveBeenCalledExactlyOnceWith(
        { action: 'disconnect', accountId: 'account_maya' }, { acceptedInputAuthority, signal: null },
      )
      expect(response.rpcResult.success).toBe(true)
      expect(JSON.parse(response.rpcResult.contentItems[0]!.text!)).toEqual({ action: 'disconnect', status })
    },
  )

  for (const testCase of [
    {
      action: 'list_accounts',
      expectedHint: 'Retry list_accounts. If it repeats, treat device management as temporarily unavailable.',
      retryable: true,
      response: {
        action: 'connect',
        link: {
          authorizationUrl: `https://example.invalid/${PRIVATE_HOSTED_DEVICE_SENTINEL}`,
          connectUrl: `https://example.invalid/${PRIVATE_HOSTED_DEVICE_SENTINEL}`,
          expiresAt: '2026-08-24T01:00:00.000Z',
          provider: 'synthetic-provider',
          providerLabel: PRIVATE_HOSTED_DEVICE_SENTINEL,
        },
      },
    },
    {
      action: 'connect',
      expectedHint: 'Run list_accounts and inspect the current account state before deciding whether to retry connect.',
      retryable: false,
      response: {
        accountId: PRIVATE_HOSTED_DEVICE_SENTINEL,
        action: 'reconcile',
        occurredAt: '2026-08-24T00:00:00.000Z',
        status: 'queued',
      },
    },
    {
      action: 'reconcile',
      expectedHint: 'Run list_accounts and inspect the current account state before deciding whether to retry reconcile.',
      retryable: false,
      response: {
        accounts: [],
        action: 'list_accounts',
        provider: null,
        sourceProvider: null,
      },
    },
    {
      action: 'configure_no_data_outreach',
      expectedHint: NO_DATA_OUTREACH_EFFECT_ONCE_HINT,
      retryable: false,
      response: {
        accounts: [{
          accountId: PRIVATE_HOSTED_DEVICE_SENTINEL,
          displayName: PRIVATE_HOSTED_DEVICE_SENTINEL,
          lastErrorCode: PRIVATE_HOSTED_DEVICE_SENTINEL,
          lastSyncCompletedAt: null,
          provider: PRIVATE_HOSTED_DEVICE_SENTINEL,
          status: 'active' as const,
        }],
        action: 'list_accounts',
        provider: PRIVATE_HOSTED_DEVICE_SENTINEL,
        sourceProvider: PRIVATE_HOSTED_DEVICE_SENTINEL,
      },
    },
  ] as const) {
    it(`identifies a mismatched response to ${testCase.action}`, async () => {
      const request = testCase.action === 'connect'
        ? { action: 'connect' as const, provider: 'synthetic-provider' }
        : testCase.action === 'reconcile'
          ? { accountId: 'synthetic-account', action: 'reconcile' as const }
          : testCase.action === 'configure_no_data_outreach'
            ? {
                action: 'configure_no_data_outreach' as const,
                mode: 'off' as const,
                sourceProvider: 'private-source-provider',
              }
            : { action: 'list_accounts' as const }
      const deviceRequest = vi.fn(async () => testCase.response)
      const result = await executeDeviceDynamicTool({
        acceptedInputAuthority: testCase.action === 'configure_no_data_outreach'
          ? { assistantInputId: 'synthetic-private-input' }
          : null,
        deviceTool: {
          request: deviceRequest,
        },
        request: { kind: 'device', request },
      })

      const { parsed, text } = readToolError(result)
      expect(result.rpcResult.success).toBe(false)
      expect(parsed.error).toEqual({
        code: 'device_response_mismatch',
        hint: testCase.expectedHint,
        message: testCase.action === 'configure_no_data_outreach'
          ? 'The no-data outreach response was invalid, so completion could not be confirmed.'
          : 'The device response action did not match the requested action.',
        retryable: testCase.retryable,
        stage: `device-${testCase.action.replace(/_/gu, '-')}`,
      })
      expect(deviceRequest).toHaveBeenCalledTimes(1)
      expect(text).not.toContain(PRIVATE_HOSTED_DEVICE_SENTINEL)
      expect(text).not.toContain('private-source-provider')
    })
  }

  for (const testCase of [
    { behavior: 'oversized-response', name: 'an unreadable post-effect response' },
    { behavior: 'failure', name: 'a pre-response failure' },
    { behavior: 'cancellation', name: 'cancellation with unknown completion' },
  ] as const) {
    it(`keeps ${testCase.name} terminal for no-data outreach`, async () => {
      const abortController = new AbortController()
      const deviceRequest = vi.fn(async () => {
        if (testCase.behavior === 'oversized-response') {
          return {
            action: 'configure_no_data_outreach' as const,
            effectiveAfterDays: null,
            setting: 'off' as const,
            sourceProvider: PRIVATE_HOSTED_DEVICE_SENTINEL.repeat(4_000),
            status: 'saved' as const,
          }
        }
        if (testCase.behavior === 'cancellation') {
          abortController.abort(new DOMException(PRIVATE_HOSTED_DEVICE_SENTINEL, 'AbortError'))
          throw abortController.signal.reason
        }
        throw new Error(`${PRIVATE_HOSTED_DEVICE_SENTINEL}: private-source-provider`)
      })
      const result = await executeDeviceDynamicTool({
        abortSignal: testCase.behavior === 'cancellation'
          ? abortController.signal
          : null,
        acceptedInputAuthority: { assistantInputId: 'synthetic-private-input' },
        deviceTool: { request: deviceRequest },
        request: {
          kind: 'device',
          request: {
            action: 'configure_no_data_outreach',
            mode: 'off',
            sourceProvider: 'private-source-provider',
          },
        },
      })

      const { parsed, text } = readToolError(result)
      expect(parsed.error).toEqual({
        code: 'device_operation_outcome_unknown',
        hint: NO_DATA_OUTREACH_EFFECT_ONCE_HINT,
        message: 'The no-data outreach change completion could not be confirmed.',
        retryable: false,
        stage: 'device-configure-no-data-outreach',
      })
      expect(deviceRequest).toHaveBeenCalledTimes(1)
      expect(text).not.toContain(PRIVATE_HOSTED_DEVICE_SENTINEL)
      expect(text).not.toContain('private-source-provider')
      expect(text).not.toContain('list_accounts')
    })
  }

  it('projects an allowlisted provider failure without echoing raw error context', async () => {
    const privateDetail = 'private-provider-response in /private/workspace/device.json'
    const result = await executeDeviceDynamicTool({
      deviceTool: {
        request: vi.fn(async () => {
          throw new VaultCliError(
            'device_connect_provider_unavailable',
            privateDetail,
            { providerBody: privateDetail },
          )
        }),
      },
      request: {
        kind: 'device',
        request: { action: 'connect', provider: 'synthetic-provider' },
      },
    })

    const { parsed, text } = readToolError(result)
    expect(result.rpcResult.success).toBe(false)
    expect(parsed.error).toEqual({
      code: 'device_connect_provider_unavailable',
      hint: 'Retry connect with a provider exposed in the current device context.',
      message: 'That device provider is not available to connect.',
      retryable: false,
      stage: 'device-connect',
    })
    expect(text).not.toContain(privateDetail)
    expect(text).not.toContain('synthetic-provider')
  })

  it('gives reconciliation an explicit retry decision', async () => {
    const result = await executeDeviceDynamicTool({
      deviceTool: {
        request: vi.fn(async () => {
          throw new VaultCliError(
            'device_reconcile_unavailable',
            'Device account reconciliation is not available right now.',
          )
        }),
      },
      request: {
        kind: 'device',
        request: { accountId: 'synthetic-account', action: 'reconcile' },
      },
    })

    expect(readToolError(result).parsed.error).toMatchObject({
      code: 'device_reconcile_unavailable',
      retryable: true,
      stage: 'device-reconcile',
    })
  })

  for (const testCase of [
    {
      action: 'reconcile',
      code: 'ACCOUNT_DISCONNECTED',
      hint: 'Run list_accounts again, then connect its provider before retrying reconcile.',
      message: 'This device account must be reconnected before reconciliation.',
      retryable: false,
      status: 409,
    },
    {
      action: 'reconcile',
      code: 'ACCOUNT_REAUTHORIZATION_REQUIRED',
      hint: 'Run list_accounts again, then connect its provider before retrying reconcile.',
      message: 'This device account must be reconnected before reconciliation.',
      retryable: false,
      status: 409,
    },
    {
      action: 'reconcile',
      code: 'CONNECTION_NOT_FOUND',
      hint: 'Run list_accounts and retry reconcile with a current accountId.',
      message: 'That device account is no longer available.',
      retryable: false,
      status: 404,
    },
    {
      action: 'reconcile',
      code: 'RECONCILE_WAKE_NOT_ACCEPTED',
      hint: 'Retry reconcile later for the same account.',
      message: 'Device reconciliation could not be queued right now.',
      retryable: true,
      status: 503,
    },
    {
      action: 'connect',
      code: 'HOSTED_DEVICE_CONNECT_LINK_UNAVAILABLE',
      hint: 'Retry connect later for the same provider.',
      message: 'Device connection links are temporarily unavailable.',
      retryable: true,
      status: 503,
    },
    {
      action: 'connect',
      code: 'HOSTED_DEVICE_CONNECT_PERSONAL_MEMBER_REQUIRED',
      hint: 'Continue in the member\'s private Murph conversation before retrying connect.',
      message: 'Device connections require a private member conversation.',
      retryable: false,
      status: 403,
    },
    {
      action: 'connect',
      code: 'HOSTED_DEVICE_CONNECT_TARGET_NOT_CONFIGURED',
      hint: 'Retry connect with a provider exposed in the current device context.',
      message: 'That device provider is not configured for connection.',
      retryable: false,
      status: 404,
    },
    {
      action: 'connect',
      code: 'INVALID_REQUEST',
      hint: 'Retry connect with one provider from the current device context and no extra fields.',
      message: 'The device connection request was invalid.',
      retryable: false,
      status: 400,
    },
    {
      action: 'connect',
      code: 'HOSTED_DEVICE_CONNECT_LINK_INVALID_MESSAGING_RETURN_TARGET',
      hint: 'Continue in a supported private iMessage or Telegram conversation before retrying connect.',
      message: 'The device connection return target is invalid.',
      retryable: false,
      status: 400,
    },
  ] as const) {
    it(`projects the hosted ${testCase.code} recovery envelope`, async () => {
      const result = await executeDeviceFailure(
        createHostedWebControlPlaneResponseError(testCase),
        testCase.action,
      )

      const { parsed, text } = readToolError(result)
      expect(parsed.error).toEqual({
        code: testCase.code,
        hint: testCase.hint,
        message: testCase.message,
        retryable: testCase.retryable,
        stage: `device-${testCase.action}`,
      })
      expect(text).not.toContain(PRIVATE_HOSTED_DEVICE_SENTINEL)
    })
  }

  it('requires state inspection after an unknown reconcile outcome', async () => {
    const privateCode = 'PRIVATE_HOSTED_DEVICE_FAILURE'
    const result = await executeDeviceFailure(
      createHostedWebControlPlaneResponseError({
        code: privateCode,
        retryable: true,
        status: 503,
      }),
      'reconcile',
    )

    const { parsed, text } = readToolError(result)
    expect(parsed.error).toEqual({
      code: 'device_operation_outcome_unknown',
      hint: 'Run list_accounts and inspect the current account state before deciding whether to retry reconcile.',
      message: 'The device operation completion could not be confirmed.',
      retryable: false,
      stage: 'device-reconcile',
    })
    expect(text).not.toContain(privateCode)
    expect(text).not.toContain(PRIVATE_HOSTED_DEVICE_SENTINEL)
  })

  it('requires state inspection after a malformed reconcile failure', async () => {
    const result = await executeDeviceFailure(
      createHostedWebControlPlaneResponseError({
        code: 'RECONCILE_WAKE_NOT_ACCEPTED',
        contextStatus: 409,
        retryable: true,
        status: 503,
      }),
      'reconcile',
    )

    const { parsed, text } = readToolError(result)
    expect(parsed.error).toEqual({
      code: 'device_operation_outcome_unknown',
      hint: 'Run list_accounts and inspect the current account state before deciding whether to retry reconcile.',
      message: 'The device operation completion could not be confirmed.',
      retryable: false,
      stage: 'device-reconcile',
    })
    expect(text).not.toContain(PRIVATE_HOSTED_DEVICE_SENTINEL)
  })

  it('does not invent retryability when a known hosted failure omits it', async () => {
    const result = await executeDeviceFailure(
      createHostedWebControlPlaneResponseError({
        code: 'RECONCILE_WAKE_NOT_ACCEPTED',
        status: 503,
      }),
      'reconcile',
    )

    expect(readToolError(result).parsed.error).toEqual({
      code: 'device_operation_outcome_unknown',
      hint: 'Run list_accounts and inspect the current account state before deciding whether to retry reconcile.',
      message: 'The device operation completion could not be confirmed.',
      retryable: false,
      stage: 'device-reconcile',
    })
  })

  it('does not project an allowlisted hosted code onto the wrong device action', async () => {
    const result = await executeDeviceFailure(
      createHostedWebControlPlaneResponseError({
        code: 'RECONCILE_WAKE_NOT_ACCEPTED',
        retryable: true,
        status: 503,
      }),
      'connect',
    )

    expect(readToolError(result).parsed.error).toEqual({
      code: 'device_operation_outcome_unknown',
      hint: 'Run list_accounts and inspect the current account state before deciding whether to retry connect.',
      message: 'The device operation completion could not be confirmed.',
      retryable: false,
      stage: 'device-connect',
    })
  })

  it('allows an unknown non-cancellation list failure to be retried safely', async () => {
    const privateDetail = 'access_token=<REDACTED>'
    const result = await executeDeviceDynamicTool({
      deviceTool: {
        request: vi.fn(async () => {
          throw new Error(privateDetail)
        }),
      },
      request: {
        kind: 'device',
        request: { action: 'list_accounts' },
      },
    })

    const { parsed, text } = readToolError(result)
    expect(parsed.error).toEqual({
      code: 'device_operation_unavailable',
      hint: 'Retry list_accounts. If it repeats, treat device management as temporarily unavailable.',
      message: 'The device operation could not be completed.',
      retryable: true,
      stage: 'device-list-accounts',
    })
    expect(text).not.toContain(privateDetail)
  })

  it('keeps caller cancellation distinct from a recoverable list failure', async () => {
    const abortController = new AbortController()
    const privateDetail = 'private caller cancellation reason'
    const result = await executeDeviceDynamicTool({
      abortSignal: abortController.signal,
      deviceTool: {
        request: vi.fn(async () => {
          abortController.abort(new DOMException(privateDetail, 'AbortError'))
          throw abortController.signal.reason
        }),
      },
      request: {
        kind: 'device',
        request: { action: 'list_accounts' },
      },
    })

    const { parsed, text } = readToolError(result)
    expect(parsed.error).toEqual({
      code: 'device_operation_cancelled',
      hint: 'Do not retry unless the member asks to continue.',
      message: 'The device operation was cancelled.',
      retryable: false,
      stage: 'device-list-accounts',
    })
    expect(text).not.toContain(privateDetail)
  })

  it('tells the model how to narrow an oversized account list', async () => {
    const result = await executeDeviceDynamicTool({
      deviceTool: {
        request: vi.fn(async () => ({
          accounts: Array.from({ length: 1_000 }, (_, index) => ({
            accountId: `synthetic-account-${index}-${'x'.repeat(80)}`,
            displayName: null,
            lastErrorCode: null,
            lastSyncCompletedAt: null,
            provider: 'synthetic-provider',
            status: 'active' as const,
          })),
          action: 'list_accounts' as const,
          provider: null,
          sourceProvider: null,
        })),
      },
      request: {
        kind: 'device',
        request: { action: 'list_accounts' },
      },
    })

    expect(readToolError(result).parsed.error).toEqual({
      code: 'device_result_too_large',
      hint: 'Retry list_accounts with a provider or sourceProvider filter.',
      message: 'The device result is too large.',
      retryable: false,
      stage: 'device-list-accounts',
    })
  })
})
