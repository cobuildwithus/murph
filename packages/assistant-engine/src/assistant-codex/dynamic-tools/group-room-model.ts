import type { MurphDynamicToolExecutionResult } from '../dynamic-tools.js'
import { toolTextResult as groupRoomModelTextResult } from '../tool-failure-diagnostics.js'
import * as z from '@murphai/contracts/zod-runtime'

import type {
  AssistantHostedUserActionScope,
} from '../../assistant/hosted-tool-context.js'
import {
  deleteAssistantGroupRoomModel,
  patchAssistantGroupRoomModel,
  readAssistantGroupRoomModelState,
  replaceAssistantGroupRoomModel,
} from '../../assistant/group-room-model.js'
import { assistantConversationHistoryUtf8Bytes } from '../../assistant/shared.js'
import type {
  SafeToolCallValidationDigest,
} from '../../assistant/tool-validation-digest.js'
import { parseDynamicToolArguments } from './dynamic-tool-wrapper.js'

const groupRoomModelBodySchema = z
  .string()
  .trim()
  .min(1)

const groupRoomModelPatchReplacementSchema = z.object({
  newText: z.string(),
  oldText: z.string().min(1),
}).strict()

const groupRoomModelArgumentsInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('show') }).strict(),
  z.object({
    action: z.literal('patch'),
    append: groupRoomModelBodySchema.optional(),
    expectedDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    replacements: z.array(groupRoomModelPatchReplacementSchema).min(1).max(20).optional(),
  }).strict(),
  z.object({
    action: z.literal('upsert'),
    body: groupRoomModelBodySchema,
    expectedDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  }).strict(),
  z.object({
    action: z.literal('delete'),
    expectedDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  }).strict(),
])

const groupRoomModelArgumentsSchema = groupRoomModelArgumentsInputSchema.superRefine(
  (value, ctx) => {
    if (
      value.action === 'patch' &&
      value.append === undefined &&
      (value.replacements === undefined || value.replacements.length === 0)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'patch requires replacements or append',
      })
    }
  },
)

/**
 * Upkeep rules for the optional `Photo references` subsection. They apply only
 * during silent room-model consolidation, so the consolidation prompt owns
 * them. Keeping them out of the tool description means ordinary group turns do
 * not pay for them.
 */
export const GROUP_ROOM_MODEL_PHOTO_REFERENCES_MAINTENANCE_GUIDANCE = [
  'The page may keep an optional `Photo references` subsection under `People` when supplied evidence explicitly associates a familiar conversational name with an exact `raw/captures/**` or `raw/inbox/**` image ref.',
  'Keep the exact ref and only the minimum multi-person disambiguator needed, such as "far left".',
  'Prefer `raw/captures/**`; for transient `raw/inbox/**` refs, also keep the evidence date and retire the entry after 14 days.',
  'Keep at most three useful non-duplicate refs per person, and prune contradicted or superseded entries.',
  'Never invent a ref or infer identity from facial similarity; use only explicit captions, positions, labels, and corrections.',
].join(' ')

const GROUP_ROOM_MODEL_TOOL_DESCRIPTION = [
  "Read, patch, replace, or delete this group chat's room-model page (Murph's rough notes about the room).",
  'Use on an ordinary turn only when someone asks to remember, correct, or forget room notes.',
  'Call show first to get expectedDigest.',
  'Prefer patch (exact unique oldText/newText replacements and/or append) for small edits; use upsert for a full rewrite under 64 KiB, with no raw participant handles.',
  'If show fails or a write reports stale state, stop.',
  "Never changes anyone's identity, permissions, health sharing, or personal memory.",
].join(' ')

export const MURPH_GROUP_ROOM_MODEL_TOOL = {
  namespace: 'murph',
  name: 'group_room_model',
  description: GROUP_ROOM_MODEL_TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['show', 'patch', 'upsert', 'delete'] },
      expectedDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      body: { type: 'string', minLength: 1 },
      append: { type: 'string', minLength: 1 },
      replacements: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['oldText', 'newText'],
          properties: {
            oldText: { type: 'string', minLength: 1 },
            newText: { type: 'string' },
          },
        },
      },
    },
  },
} as const

type GroupRoomModelArguments = z.infer<
  typeof groupRoomModelArgumentsSchema
>

export type GroupRoomModelDynamicToolRequest =
  | {
      args: GroupRoomModelArguments
      kind: 'group-room-model'
    }
  | {
      kind: 'invalid-group-room-model-arguments'
      validationDigest: SafeToolCallValidationDigest
    }

export function readGroupRoomModelDynamicToolRequest(input: {
  arguments: unknown
  tool: string | null
}): GroupRoomModelDynamicToolRequest | null {
  if (input.tool !== MURPH_GROUP_ROOM_MODEL_TOOL.name) {
    return null
  }

  const parsed = parseDynamicToolArguments({
    schema: groupRoomModelArgumentsSchema,
    schemaRootKeys: ['action', 'append', 'body', 'expectedDigest', 'replacements'],
    toolName: 'murph.group_room_model',
    value: input.arguments,
  })

  return parsed.ok
    ? { args: parsed.args, kind: 'group-room-model' }
    : {
        kind: 'invalid-group-room-model-arguments',
        validationDigest: parsed.validationDigest,
      }
}

export async function executeGroupRoomModelDynamicTool(input: {
  /** Digest of the page body already in this turn's context, if any. */
  injectedDigest?: string | null
  request: Extract<
    GroupRoomModelDynamicToolRequest,
    { kind: 'group-room-model' }
  >
  userActionScope: AssistantHostedUserActionScope | null
  vaultRoot: string | null
  managedMaintenanceAuthorized?: boolean
  readGroupRoomModelState?: typeof readAssistantGroupRoomModelState
}): Promise<MurphDynamicToolExecutionResult> {
  if (
    input.managedMaintenanceAuthorized !== true &&
    (
      input.userActionScope?.conversationScope !== 'group' ||
      input.userActionScope.acceptedInputIds.length === 0
    )
  ) {
    return groupRoomModelTextResult(
      false,
      'group room-model updates are unavailable for this conversation',
      'authority_rejected',
    )
  }
  if (!input.vaultRoot) {
    return groupRoomModelTextResult(
      false,
      'group room-model updates require a vault',
      'unavailable',
    )
  }

  try {
    const state = await (
      input.readGroupRoomModelState ?? readAssistantGroupRoomModelState
    )({
      vaultRoot: input.vaultRoot,
    })
    if (state.kind === 'unavailable') {
      return groupRoomModelTextResult(
        false,
        'group room-model state could not be read; no update was made',
        'unavailable',
      )
    }

    if (input.request.args.action === 'show') {
      // An ordinary group turn already carries the active page. While it is
      // unchanged, show returns only the digest a write needs, not a second
      // copy of the body that would stay in context for the rest of the turn.
      const bodyInContext = state.kind === 'present'
        && input.injectedDigest === state.digest
      return {
        ...groupRoomModelTextResult(
          true,
          JSON.stringify(
            state.kind === 'present'
              ? {
                  ...(bodyInContext ? { bodyInContext } : { body: state.body }),
                  bodyUtf8Bytes: assistantConversationHistoryUtf8Bytes(
                    state.body,
                  ),
                  digest: state.digest,
                  status: state.status,
                }
              : {
                  body: null,
                  bodyUtf8Bytes: 0,
                  digest: state.digest,
                  status: 'missing',
                },
          ),
        ),
        ...(state.kind === 'present' && state.status === 'active'
          ? { groupRoomModelDigestPatch: { digest: state.digest } }
          : { groupRoomModelDigestPatch: { digest: null } }),
      }
    }

    const result = await executeGroupRoomModelWriteAction({
      args: input.request.args,
      injectedDigest: input.injectedDigest,
      managedMaintenanceAuthorized: input.managedMaintenanceAuthorized === true,
      state,
      vaultRoot: input.vaultRoot,
    })
    return result
  } catch (error) {
    return groupRoomModelTextResult(
      false,
      'group room-model update could not be completed',
      'handler_exception', error,
    )
  }
}

async function executeGroupRoomModelWriteAction(input: {
  args: Exclude<GroupRoomModelArguments, { action: 'show' }>
  injectedDigest?: string | null
  managedMaintenanceAuthorized: boolean
  state: Exclude<Awaited<ReturnType<typeof readAssistantGroupRoomModelState>>, { kind: 'unavailable' }>
  vaultRoot: string
}): Promise<MurphDynamicToolExecutionResult> {
  if (
    input.args.action !== 'delete' &&
    input.managedMaintenanceAuthorized &&
    input.state.kind === 'present' &&
    input.state.status !== 'active'
  ) {
    return groupRoomModelTextResult(
      false,
      'silent maintenance must not reactivate inactive group room-model state; no update was made',
      'authority_rejected',
    )
  }

  if (input.args.action === 'delete') {
    await deleteAssistantGroupRoomModel({
      expectedDigest: input.args.expectedDigest,
      vaultRoot: input.vaultRoot,
    })
    return {
      ...groupRoomModelTextResult(
        true,
        JSON.stringify({ status: 'deleted' }),
      ),
      groupRoomModelDigestPatch: { digest: null },
    }
  }

  if (input.args.action === 'patch') {
    const saved = await patchAssistantGroupRoomModel({
      append: input.args.append,
      expectedDigest: input.args.expectedDigest,
      replacements: input.args.replacements,
      vaultRoot: input.vaultRoot,
    })
    return {
      ...groupRoomModelTextResult(
        true,
        JSON.stringify({ digest: saved.digest, status: 'updated' }),
      ),
      groupRoomModelDigestPatch: {
        digest:
          input.injectedDigest === input.args.expectedDigest
            ? saved.digest
            : null,
      },
    }
  }

  const saved = await replaceAssistantGroupRoomModel({
    body: input.args.body,
    expectedDigest: input.args.expectedDigest,
    vaultRoot: input.vaultRoot,
  })
  return {
    ...groupRoomModelTextResult(
      true,
      JSON.stringify({ digest: saved.digest, status: 'updated' }),
    ),
    groupRoomModelDigestPatch: { digest: saved.digest },
  }
}
