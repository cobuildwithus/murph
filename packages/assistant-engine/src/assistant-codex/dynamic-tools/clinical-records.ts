import * as z from '@murphai/contracts/zod-runtime'

import type {
  SafeToolCallValidationDigest,
} from '../../assistant/tool-validation-digest.js'
import { parseDynamicToolArguments } from './dynamic-tool-wrapper.js'

const clinicalRecordsConnectLinkArgumentsSchema = z.object({}).strict()

export const MURPH_CREATE_CLINICAL_RECORDS_CONNECT_LINK_TOOL = {
  namespace: 'murph',
  name: 'create_clinical_records_connect_link',
  description: [
    'Create a Murph link for the current user to connect their hospital or clinic patient-portal records.',
    'Use it in a private conversation when the user asks to connect or import their provider records, or on a scheduled occurrence whose saved instructions ask for the link.',
    'Put the returned connectUrl in the reply unchanged.',
    'Each link is single-use and expires quickly, so create a new one each time and never reuse an earlier link.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {},
  },
} as const

export type ClinicalRecordsConnectLinkDynamicToolRequest =
  | {
      kind: 'create-clinical-records-connect-link'
    }
  | {
      kind: 'invalid-clinical-records-connect-link-arguments'
      validationDigest: SafeToolCallValidationDigest
    }

export function readClinicalRecordsConnectLinkDynamicToolRequest(input: {
  arguments: unknown
  tool: string | null
}): ClinicalRecordsConnectLinkDynamicToolRequest | null {
  if (input.tool !== MURPH_CREATE_CLINICAL_RECORDS_CONNECT_LINK_TOOL.name) {
    return null
  }

  const parsed = parseDynamicToolArguments({
    schema: clinicalRecordsConnectLinkArgumentsSchema,
    toolName: 'murph.create_clinical_records_connect_link',
    value: input.arguments,
  })

  return parsed.ok
    ? { kind: 'create-clinical-records-connect-link' }
    : {
        kind: 'invalid-clinical-records-connect-link-arguments',
        validationDigest: parsed.validationDigest,
      }
}

const directorySearchArgumentsSchema = z.object({
  query: z.string().trim().min(2).max(120)
    .describe('A doctor, hospital or clinic name, a city, or a 5-digit ZIP, as the member would type it in the app.'),
}).strict()

export const MURPH_SEARCH_CLINICAL_RECORDS_DIRECTORY_TOOL = {
  namespace: 'murph',
  name: 'search_clinical_records_directory',
  description: [
    'Search the doctors and hospitals whose medical records the member can connect in Murph. A city or ZIP lists hospitals; doctors match by name only.',
    'Use it in a private conversation to find or confirm the place the member means; when they cannot name it, read health-records first.',
    'Returns up to five hospitals and five doctors with kind, name and place; a doctor also has specialty, practice and recordsFrom, the hospital that holds their records.',
    'connectUrl is a link to connect that place in Murph, missing when the place cannot connect yet. Put it in the reply unchanged.',
    'No match does not mean the place does not exist. After an error, never make up a link.',
  ].join(' '),
  inputSchema: z.toJSONSchema(directorySearchArgumentsSchema, { io: 'input' }),
} as const

export type ClinicalRecordsDirectorySearchDynamicToolRequest =
  | {
      kind: 'search-clinical-records-directory'
      query: string
    }
  | {
      kind: 'invalid-clinical-records-directory-search-arguments'
      validationDigest: SafeToolCallValidationDigest
    }

export function readClinicalRecordsDirectorySearchDynamicToolRequest(input: {
  arguments: unknown
  tool: string | null
}): ClinicalRecordsDirectorySearchDynamicToolRequest | null {
  if (input.tool !== MURPH_SEARCH_CLINICAL_RECORDS_DIRECTORY_TOOL.name) {
    return null
  }

  const parsed = parseDynamicToolArguments({
    schema: directorySearchArgumentsSchema,
    toolName: 'murph.search_clinical_records_directory',
    value: input.arguments,
  })

  return parsed.ok
    ? { kind: 'search-clinical-records-directory', query: parsed.args.query }
    : {
        kind: 'invalid-clinical-records-directory-search-arguments',
        validationDigest: parsed.validationDigest,
      }
}
