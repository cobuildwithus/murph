import assert from 'node:assert/strict'
import { describe, expect, it, vi } from 'vitest'
import { VaultCliError } from '@murphai/operator-config/vault-cli-errors'

import {
  searchSupplementLabels,
  searchSupplementLabelsBatch,
} from '../src/supplement-labels.js'

const hostedRuntimeEnv = {
  MURPH_DATA_API_KEY: 'signed-murph-data-api-credential',
  MURPH_HOSTED_RUNTIME_PROCESS: '1',
}

const creatineLabel = {
  ingredients: ['Creatine Monohydrate'],
  supplementFacts: {
    servingSize: '1 scoop',
  },
}

const dailymedLabel = {
  otherIngredients: {
    ingredients: ['Milk Protein'],
  },
  supplementFacts: {
    servingSize: '1 bottle',
  },
}

const compactCreatineLabel = {
  servingSize: '1 scoop',
  activeIngredients: [{ name: 'Creatine Monohydrate' }],
}

const compactDailymedLabel = {
  servingSize: '1 bottle',
  otherIngredients: 'Milk Protein',
}

describe('searchSupplementLabels', () => {
  it('calls the internal supplements API with the hosted provider credential', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      items: [
        {
          id: 'dailymed:00446e6a-875c-4d46-9e13-a146c5fe7a64',
          dataOrigin: 'dailymed',
          dataOriginId: '00446e6a-875c-4d46-9e13-a146c5fe7a64',
          name: 'JBA STANOMAX Caffe Latte',
          brand: 'Advanced Pharmaceutical Services',
          upc: null,
          offMarket: false,
          label: dailymedLabel,
        },
      ],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    const result = await searchSupplementLabels(
      {
        q: 'creatine',
        limit: 2,
        includeOffMarket: true,
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    assert.deepEqual(result, {
      source: 'murph-data-api',
      query: 'creatine',
      limit: 2,
      includeOffMarket: true,
      items: [
        {
          id: 'dailymed:00446e6a-875c-4d46-9e13-a146c5fe7a64',
          dataOrigin: 'dailymed',
          dataOriginId: '00446e6a-875c-4d46-9e13-a146c5fe7a64',
          name: 'JBA STANOMAX Caffe Latte',
          brand: 'Advanced Pharmaceutical Services',
          upc: null,
          offMarket: false,
          label: compactDailymedLabel,
        },
      ],
    })
    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    assert.equal(requestUrl.origin, 'http://murph-data-api.worker')
    assert.equal(requestUrl.pathname, '/api/supplements')
    assert.equal(requestUrl.searchParams.get('q'), 'creatine')
    assert.equal(requestUrl.searchParams.get('limit'), '2')
    assert.equal(requestUrl.searchParams.get('includeOffMarket'), 'true')
    assert.equal(requestUrl.searchParams.get('compact'), 'true')
    const init = fetchMock.mock.calls[0]?.[1]
    const headers = init?.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : init?.headers
    assert.equal(
      headers && !Array.isArray(headers)
        ? headers.authorization
        : undefined,
      'Bearer signed-murph-data-api-credential',
    )
  })

  it('sends all-digit DSLD ids through the search endpoint', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      items: [
        {
          id: '82118',
          dataOrigin: 'dsld',
          dataOriginId: '82118',
          name: 'Creatine Monohydrate',
          brand: 'Example Brand',
          upc: '123456789012',
          offMarket: false,
          label: creatineLabel,
        },
      ],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    const result = await searchSupplementLabels(
      {
        q: '82118',
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    assert.deepEqual(result, {
      source: 'murph-data-api',
      query: '82118',
      limit: 2,
      includeOffMarket: false,
      items: [
        {
          id: '82118',
          dataOrigin: 'dsld',
          dataOriginId: '82118',
          name: 'Creatine Monohydrate',
          brand: 'Example Brand',
          upc: '123456789012',
          offMarket: false,
          label: compactCreatineLabel,
        },
      ],
    })
    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    assert.equal(requestUrl.pathname, '/api/supplements')
    assert.equal(requestUrl.searchParams.get('q'), '82118')
    assert.equal(requestUrl.searchParams.has('id'), false)
    assert.equal(requestUrl.searchParams.has('upc'), false)
  })

  it('preserves off-market inclusion for numeric searches', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      items: [
        {
          id: '82118',
          dataOrigin: 'dsld',
          dataOriginId: '82118',
          name: 'Legacy Creatine',
          brand: 'Example Brand',
          upc: null,
          offMarket: true,
          label: creatineLabel,
        },
      ],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    await searchSupplementLabels(
      {
        q: '82118',
        includeOffMarket: true,
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    assert.equal(requestUrl.searchParams.get('q'), '82118')
    assert.equal(requestUrl.searchParams.get('includeOffMarket'), 'true')
  })

  it('sends source-qualified external ids through the search endpoint', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      items: [
        {
          id: 'dailymed:00446e6a-875c-4d46-9e13-a146c5fe7a64',
          dataOrigin: 'dailymed',
          dataOriginId: '00446e6a-875c-4d46-9e13-a146c5fe7a64',
          name: 'JBA STANOMAX Caffe Latte',
          brand: 'Advanced Pharmaceutical Services',
          upc: null,
          offMarket: false,
          label: dailymedLabel,
        },
      ],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    const result = await searchSupplementLabels(
      {
        q: 'dailymed:00446e6a-875c-4d46-9e13-a146c5fe7a64',
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    assert.equal(result.items[0]?.id, 'dailymed:00446e6a-875c-4d46-9e13-a146c5fe7a64')
    assert.equal(result.items[0]?.dataOrigin, 'dailymed')
    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    assert.equal(requestUrl.pathname, '/api/supplements')
    assert.equal(requestUrl.searchParams.get('q'), 'dailymed:00446e6a-875c-4d46-9e13-a146c5fe7a64')
    assert.equal(requestUrl.searchParams.has('id'), false)
    assert.equal(requestUrl.searchParams.has('upc'), false)
  })

  it('keeps colon text with spaces on normal search', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      items: [],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    await searchSupplementLabels(
      {
        q: 'brand: creatine',
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    assert.equal(requestUrl.searchParams.get('q'), 'brand: creatine')
    assert.equal(requestUrl.searchParams.get('limit'), '2')
    assert.equal(requestUrl.searchParams.get('compact'), 'true')
    assert.equal(requestUrl.searchParams.has('id'), false)
  })

  it('tolerates metadata-only search responses during deploy skew', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      items: [
        {
          id: '82118',
          dataOrigin: 'dsld',
          dataOriginId: '82118',
          name: 'Creatine Monohydrate',
          brand: null,
          upc: null,
          offMarket: false,
        },
      ],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    const result = await searchSupplementLabels(
      {
        q: 'creatine',
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    assert.deepEqual(result.items, [
      {
        id: '82118',
        dataOrigin: 'dsld',
        dataOriginId: '82118',
        name: 'Creatine Monohydrate',
        brand: null,
        upc: null,
        offMarket: false,
      },
    ])
  })

  it('sends GTIN-shaped UPC input through the search endpoint', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      items: [
        {
          id: '82118',
          dataOrigin: 'dsld',
          dataOriginId: '82118',
          name: 'Creatine Monohydrate',
          brand: null,
          upc: '123456789012',
          offMarket: false,
          label: creatineLabel,
        },
      ],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    await searchSupplementLabels(
      {
        q: '123-456-789012',
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    assert.equal(requestUrl.pathname, '/api/supplements')
    assert.equal(requestUrl.searchParams.get('q'), '123-456-789012')
    assert.equal(requestUrl.searchParams.has('id'), false)
    assert.equal(requestUrl.searchParams.has('upc'), false)
  })

  it('sends all-digit GTIN input through the search endpoint', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      items: [
        {
          id: '82118',
          dataOrigin: 'dsld',
          dataOriginId: '82118',
          name: 'Creatine Monohydrate',
          brand: null,
          upc: '123456789012',
          offMarket: false,
          label: creatineLabel,
        },
      ],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    const result = await searchSupplementLabels(
      {
        q: '123456789012',
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    assert.equal(result.items[0]?.upc, '123456789012')
    assert.equal(fetchMock.mock.calls.length, 1)
    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    assert.equal(requestUrl.searchParams.get('q'), '123456789012')
    assert.equal(requestUrl.searchParams.has('id'), false)
    assert.equal(requestUrl.searchParams.has('upc'), false)
  })

  it('returns an empty result when the search endpoint has no matches', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      items: [],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    const result = await searchSupplementLabels(
      {
        q: '82118',
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    assert.deepEqual(result.items, [])
    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    assert.equal(requestUrl.searchParams.get('q'), '82118')
  })

  it('classifies malformed successful responses without exposing their body', async () => {
    const providerBody = 'private-malformed-provider-body'
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ items: providerBody }),
      {
        headers: {
          'content-type': 'application/json; charset=utf-8',
        },
        status: 200,
      },
    ))

    const error = await searchSupplementLabels(
      { q: 'private-supplement-query' },
      { env: hostedRuntimeEnv, fetchImpl: fetchMock },
    ).catch((cause: unknown) => cause)

    assert.ok(error instanceof VaultCliError)
    assert.equal(error.code, 'supplement_labels_api_invalid_response')
    assert.equal(error.context?.failureStage, 'response_validation')
    assert.equal(error.context?.retryable, false)
    assert.equal(error.context?.stage, 'response')
    assert.equal(error.context?.status, 200)
    assert.equal(error.context?.issues, undefined)
    assert.match(error.message, /expected label schema \(HTTP 200\)/u)
    assert.equal('repair' in error, false)
    assert.doesNotMatch(
      JSON.stringify({
        context: error.context,
        message: error.message,
      }),
      /private-malformed-provider-body|private-supplement-query/u,
    )
  })

  it('fails explicitly outside hosted assistant runtime', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('unexpected'))

    await expect(
      searchSupplementLabels(
        {
          q: 'creatine',
        },
        {
          env: {},
          fetchImpl: fetchMock,
        },
      ),
    ).rejects.toMatchObject({
      code: 'supplement_labels_api_hosted_only',
      message: 'Supplement label search runs through the hosted Murph data API and is only available inside hosted assistant runtime.',
    })
    assert.equal(fetchMock.mock.calls.length, 0)
  })
})

describe('searchSupplementLabelsBatch', () => {
  it('posts multiple hosted supplement label queries through the internal data API', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      results: [
        {
          query: 'creatine',
          items: [
            {
              id: '82118',
              dataOrigin: 'dsld',
              dataOriginId: '82118',
              name: 'Creatine Monohydrate',
              brand: null,
              upc: null,
              offMarket: false,
              label: creatineLabel,
            },
          ],
        },
        {
          query: 'blueprint bryan johnson',
          items: [
            {
              id: 'dailymed:blueprint',
              dataOrigin: 'dailymed',
              dataOriginId: 'blueprint',
              name: 'Blueprint Essential Capsules',
              brand: 'Blueprint',
              upc: null,
              offMarket: false,
              label: dailymedLabel,
            },
          ],
        },
      ],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    const result = await searchSupplementLabelsBatch(
      {
        queries: [' creatine ', 'blueprint bryan johnson'],
        limit: 3,
        includeOffMarket: true,
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    assert.deepEqual(result, {
      source: 'murph-data-api',
      queries: ['creatine', 'blueprint bryan johnson'],
      limit: 3,
      includeOffMarket: true,
      results: [
        {
          query: 'creatine',
          items: [
            {
              id: '82118',
              dataOrigin: 'dsld',
              dataOriginId: '82118',
              name: 'Creatine Monohydrate',
              brand: null,
              upc: null,
              offMarket: false,
              label: compactCreatineLabel,
            },
          ],
        },
        {
          query: 'blueprint bryan johnson',
          items: [
            {
              id: 'dailymed:blueprint',
              dataOrigin: 'dailymed',
              dataOriginId: 'blueprint',
              name: 'Blueprint Essential Capsules',
              brand: 'Blueprint',
              upc: null,
              offMarket: false,
              label: compactDailymedLabel,
            },
          ],
        },
      ],
    })

    assert.equal(fetchMock.mock.calls.length, 1)
    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    assert.equal(requestUrl.origin, 'http://murph-data-api.worker')
    assert.equal(requestUrl.pathname, '/api/supplements')
    assert.equal(requestUrl.search, '')
    const init = fetchMock.mock.calls[0]?.[1]
    assert.equal(init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(init?.body)), {
      queries: ['creatine', 'blueprint bryan johnson'],
      limit: 3,
      includeOffMarket: true,
      compact: true,
    })
    const headers = init?.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : init?.headers
    assert.equal(
      headers && !Array.isArray(headers)
        ? headers.authorization
        : undefined,
      'Bearer signed-murph-data-api-credential',
    )
    assert.equal(
      headers && !Array.isArray(headers)
        ? headers['content-type']
        : undefined,
      'application/json',
    )
  })

  it('uses one compact match per batch query by default and preserves full labels with fullLabel', async () => {
    const rawBlotedItem = {
      id: '82118',
      dataOrigin: 'dsld',
      dataOriginId: '82118',
      name: 'Magnesium Glycinate',
      brand: 'Example Labs',
      upc: '123456789012',
      offMarket: false,
      label: {
        servingSizes: [{ minQuantity: 2, maxQuantity: 2, unit: 'Capsules' }],
        servingsPerContainer: '60',
        ingredientRows: [
          {
            name: 'Magnesium',
            quantity: [{ quantity: 200, unit: 'mg' }],
            forms: [{ name: 'Magnesium Bisglycinate' }],
          },
        ],
        otheringredients: { ingredients: [{ name: 'Hypromellose' }] },
        statements: [
          { type: 'FDA Disclaimer', notes: 'These statements have not been evaluated by the FDA.' },
        ],
        contacts: [{ text: '123 Distributor Way, Austin TX' }],
      },
      contaminants: {
        status: 'known_product_tests' as const,
        murphConcernLevel: 'low' as const,
        alertCount: 0,
        alerts: [],
        observationCount: 1,
        observations: [
          {
            contaminantKey: 'lead',
            contaminantName: 'Lead',
            result: {
              operator: 'lt' as const,
              value: 0.05,
              unit: 'mcg',
              basis: 'per_serving',
              detectionLimit: { value: 0.01, unit: 'mcg' },
            },
            normalizedResult: { value: 0.05, unit: 'mcg', basis: 'per_serving' },
            source: {
              key: 'lab-1',
              name: 'ConsumerLab',
              url: 'https://example.org/report',
              reportTitle: 'Full Report',
              reportDate: '2026-01-15',
            },
            testedProduct: {
              name: 'Magnesium Glycinate',
              brand: 'Example Labs',
              upc: '123456789012',
              sourceProductId: '82118',
              matchMethod: 'exact_upc' as const,
            },
          },
        ],
      },
    }
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      results: [
        {
          query: 'magnesium',
          items: [rawBlotedItem],
        },
      ],
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
      },
      status: 200,
    }))

    const compactResult = await searchSupplementLabelsBatch(
      {
        queries: ['magnesium'],
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )

    assert.equal(compactResult.limit, 1)
    assert.deepEqual(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)), {
      queries: ['magnesium'],
      limit: 1,
      includeOffMarket: false,
      compact: true,
    })
    const compactItem = compactResult.results[0]?.items[0]
    assert.deepEqual(compactItem?.label, {
      servingSize: '2 Capsules',
      servingsPerContainer: '60',
      activeIngredients: [
        { name: 'Magnesium', amount: 200, unit: 'mg', form: 'Magnesium Bisglycinate' },
      ],
      otherIngredients: 'Hypromellose',
    })
    assert.equal('contaminants' in (compactItem ?? {}), false)
    assert.equal(compactItem?.contaminantSummary?.observationCount, 1)

    const fullResult = await searchSupplementLabelsBatch(
      {
        queries: ['magnesium'],
        fullLabel: true,
      },
      {
        env: hostedRuntimeEnv,
        fetchImpl: fetchMock,
      },
    )
    assert.deepEqual(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)), {
      queries: ['magnesium'],
      limit: 1,
      includeOffMarket: false,
    })
    assert.deepEqual(fullResult.results[0]?.items[0], rawBlotedItem)
  })

  it('rejects oversized batch queries before calling the hosted API', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('unexpected'))

    await expect(
      searchSupplementLabelsBatch(
        {
          queries: ['a'.repeat(257)],
        },
        {
          env: hostedRuntimeEnv,
          fetchImpl: fetchMock,
        },
      ),
    ).rejects.toMatchObject({
      name: 'ZodError',
    })
    assert.equal(fetchMock.mock.calls.length, 0)
  })

  it('fails explicitly outside hosted assistant runtime', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('unexpected'))

    await expect(
      searchSupplementLabelsBatch(
        {
          queries: ['creatine'],
        },
        {
          env: {},
          fetchImpl: fetchMock,
        },
      ),
    ).rejects.toMatchObject({
      code: 'supplement_labels_api_hosted_only',
      message: 'Supplement label search runs through the hosted Murph data API and is only available inside hosted assistant runtime.',
    })
    assert.equal(fetchMock.mock.calls.length, 0)
  })

  it('fails explicitly when the hosted provider credential is missing', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('unexpected'))

    await expect(
      searchSupplementLabelsBatch(
        {
          queries: ['creatine'],
        },
        {
          env: {
            MURPH_HOSTED_RUNTIME_PROCESS: '1',
          },
          fetchImpl: fetchMock,
        },
      ),
    ).rejects.toMatchObject({
      code: 'supplement_labels_api_credential_missing',
      context: {
        retryable: false,
        stage: 'configuration',
      },
      message: 'Supplement label search requires the hosted Murph data API provider credential.',
    })
    assert.equal(fetchMock.mock.calls.length, 0)
  })
})
