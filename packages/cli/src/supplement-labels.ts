import * as z from '@murphai/contracts/zod-runtime'

import {
  createHostedDataApiLabelsClient,
  hostedDataApiLabelBatchSearchInputSchema,
  hostedDataApiLabelSearchInputSchema,
  type HostedDataApiLabelsDependencies,
} from './hosted-data-api-labels.js'
import { projectCompactSupplementLabelItem } from './supplement-label-projection.js'

const SUPPLEMENT_LABELS_API_PATH = '/api/supplements'
const SUPPLEMENT_LABELS_RESULT_SOURCE = 'murph-data-api'
export const DEFAULT_SUPPLEMENT_LABEL_SEARCH_LIMIT = 2
export const DEFAULT_SUPPLEMENT_LABEL_BATCH_SEARCH_LIMIT = 1

const supplementLabelsClient = createHostedDataApiLabelsClient({
  apiPath: SUPPLEMENT_LABELS_API_PATH,
  errorCodePrefix: 'supplement_labels_api',
  resultSource: SUPPLEMENT_LABELS_RESULT_SOURCE,
  searchDescription: 'Supplement label search',
})

export const supplementLabelSearchInputSchema = hostedDataApiLabelSearchInputSchema.extend({
  fullLabel: z.boolean().optional(),
})
export const supplementLabelSearchResultSchema = supplementLabelsClient.searchResultSchema
export const supplementLabelBatchSearchInputSchema =
  hostedDataApiLabelBatchSearchInputSchema.extend({
    fullLabel: z.boolean().optional(),
  })
export const supplementLabelBatchSearchResultSchema =
  supplementLabelsClient.batchSearchResultSchema

export type SupplementLabelSearchInput = z.infer<typeof supplementLabelSearchInputSchema>
export type SupplementLabelSearchResult = z.infer<typeof supplementLabelSearchResultSchema>
export type SupplementLabelBatchSearchInput = z.infer<typeof supplementLabelBatchSearchInputSchema>
export type SupplementLabelBatchSearchResult =
  z.infer<typeof supplementLabelBatchSearchResultSchema>

export async function searchSupplementLabels(
  rawInput: SupplementLabelSearchInput,
  dependencies: HostedDataApiLabelsDependencies = {},
): Promise<SupplementLabelSearchResult> {
  const input = supplementLabelSearchInputSchema.parse(rawInput)
  const compact = input.fullLabel !== true
  const result = await supplementLabelsClient.searchLabels({
    compact,
    includeOffMarket: input.includeOffMarket,
    limit: input.limit ?? DEFAULT_SUPPLEMENT_LABEL_SEARCH_LIMIT,
    q: input.q,
  }, dependencies)

  if (!compact) {
    return result
  }

  return {
    ...result,
    items: result.items.map(projectCompactSupplementLabelItem),
  }
}

export async function searchSupplementLabelsBatch(
  rawInput: SupplementLabelBatchSearchInput,
  dependencies: HostedDataApiLabelsDependencies = {},
): Promise<SupplementLabelBatchSearchResult> {
  const input = supplementLabelBatchSearchInputSchema.parse(rawInput)
  const compact = input.fullLabel !== true
  const result = await supplementLabelsClient.searchLabelsBatch({
    compact,
    includeOffMarket: input.includeOffMarket,
    limit: input.limit ?? DEFAULT_SUPPLEMENT_LABEL_BATCH_SEARCH_LIMIT,
    queries: input.queries,
  }, dependencies)

  if (!compact) {
    return result
  }

  return {
    ...result,
    results: result.results.map((entry) => ({
      ...entry,
      items: entry.items.map(projectCompactSupplementLabelItem),
    })),
  }
}
