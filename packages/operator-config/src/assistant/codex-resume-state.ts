import * as z from '@murphai/contracts/zod-runtime'

import { normalizeNullableString } from './shared.js'

const codexRolloutRelativePathPattern =
  /^sessions\/(\d{4})\/(\d{2})\/(\d{2})\/rollout-(\d{4})-(\d{2})-(\d{2})T[^/]+-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.jsonl$/u
const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/u)
const assistantContractFingerprintSchema = sha256HexSchema
const gameRuleDigestsSchema = z.array(sha256HexSchema).max(32)
const transcriptSeenThroughSchema = z.union([
  z.literal('start'),
  z.object({
    createdAt: z.string(),
    kind: z.string(),
    textSha256: assistantContractFingerprintSchema,
  }).strict(),
])
export type TranscriptSeenThrough = z.infer<typeof transcriptSeenThroughSchema>

export const codexResumeStateSchema = z
  .object({
    assistantContractFingerprint: assistantContractFingerprintSchema.optional(),
    gameRuleDigests: gameRuleDigestsSchema.optional(),
    groupRoomModelDigest: sha256HexSchema.optional(),
    rolloutRelativePath: z.string().min(1).nullable().optional(),
    routeFingerprint: z.string().min(1),
    threadCompatibilityFingerprint: z.string().min(1).optional(),
    threadId: z.string().min(1),
    transcriptSeenThrough: transcriptSeenThroughSchema.optional(),
  })
  .strict()

export type CodexResumeState = z.infer<typeof codexResumeStateSchema>

export function normalizeCodexRolloutRelativePath(
  value: unknown,
): string | null {
  if (typeof value !== 'string') {
    return null
  }

  const normalized = value.trim()
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.includes('\\')
  ) {
    return null
  }

  const segments = normalized.split('/')
  if (segments.some((segment) =>
    segment.length === 0 || segment === '.' || segment === '..',
  )) {
    return null
  }

  const match = codexRolloutRelativePathPattern.exec(normalized)
  if (
    !match ||
    match[1] !== match[4] ||
    match[2] !== match[5] ||
    match[3] !== match[6]
  ) {
    return null
  }

  return normalized
}

export function normalizeCodexResumeState(value: unknown): CodexResumeState | null {
  const record = readRecord(value)
  if (!record) {
    return null
  }

  const threadId =
    normalizeUnknownString(record.threadId) ??
    normalizeUnknownString(record.providerSessionId)
  if (!threadId) {
    return null
  }

  const routeFingerprint =
    normalizeUnknownString(record.routeFingerprint) ??
    normalizeUnknownString(record.resumeRouteId)
  if (!routeFingerprint) {
    return null
  }
  const rolloutRelativePath =
    normalizeCodexRolloutRelativePath(record.rolloutRelativePath) ??
    normalizeCodexRolloutRelativePath(record.codexRolloutRelativePath)
  const assistantContractFingerprint = normalizeAssistantContractFingerprint(
    record.assistantContractFingerprint,
  )
  const gameRuleDigests = normalizeSha256HexList(record.gameRuleDigests)
  const groupRoomModelDigest = normalizeAssistantContractFingerprint(
    record.groupRoomModelDigest,
  )
  const threadCompatibilityFingerprint = normalizeUnknownString(
    record.threadCompatibilityFingerprint,
  )
  const transcriptSeenThrough = transcriptSeenThroughSchema.safeParse(record.transcriptSeenThrough)

  return codexResumeStateSchema.parse({
    threadId,
    routeFingerprint,
    ...(rolloutRelativePath ? { rolloutRelativePath } : {}),
    ...(assistantContractFingerprint ? { assistantContractFingerprint } : {}),
    ...(gameRuleDigests.length > 0 ? { gameRuleDigests } : {}),
    ...(groupRoomModelDigest ? { groupRoomModelDigest } : {}),
    ...(threadCompatibilityFingerprint ? { threadCompatibilityFingerprint } : {}),
    ...(transcriptSeenThrough.success ? { transcriptSeenThrough: transcriptSeenThrough.data } : {}),
  })
}

export function buildCodexResumeState(input: {
  assistantContractFingerprint?: string | null
  gameRuleDigests?: readonly string[] | null
  groupRoomModelDigest?: string | null
  rolloutRelativePath?: string | null
  routeFingerprint: string | null | undefined
  threadCompatibilityFingerprint?: string | null
  threadId: string | null | undefined
  transcriptSeenThrough?: TranscriptSeenThrough
}): CodexResumeState | null {
  const threadId = normalizeNullableString(input.threadId)
  if (!threadId) {
    return null
  }

  const routeFingerprint = normalizeNullableString(input.routeFingerprint)
  if (!routeFingerprint) {
    return null
  }
  const rolloutRelativePath = normalizeCodexRolloutRelativePath(
    input.rolloutRelativePath,
  )
  const assistantContractFingerprint = normalizeNullableString(
    input.assistantContractFingerprint,
  )
  const gameRuleDigests = normalizeSha256HexList(input.gameRuleDigests)
  const groupRoomModelDigest = normalizeAssistantContractFingerprint(
    input.groupRoomModelDigest,
  )
  const threadCompatibilityFingerprint = normalizeNullableString(
    input.threadCompatibilityFingerprint,
  )

  return codexResumeStateSchema.parse({
    threadId,
    routeFingerprint,
    ...(rolloutRelativePath ? { rolloutRelativePath } : {}),
    ...(assistantContractFingerprint ? { assistantContractFingerprint } : {}),
    ...(gameRuleDigests.length > 0 ? { gameRuleDigests } : {}),
    ...(groupRoomModelDigest ? { groupRoomModelDigest } : {}),
    ...(threadCompatibilityFingerprint ? { threadCompatibilityFingerprint } : {}),
    ...(input.transcriptSeenThrough !== undefined ? { transcriptSeenThrough: input.transcriptSeenThrough } : {}),
  })
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function normalizeUnknownString(value: unknown): string | null {
  return normalizeNullableString(typeof value === 'string' ? value : null)
}

function normalizeAssistantContractFingerprint(value: unknown): string | null {
  const normalized = normalizeUnknownString(value)
  return normalized && assistantContractFingerprintSchema.safeParse(normalized).success
    ? normalized
    : null
}

function normalizeSha256HexList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  const unique = new Set<string>()
  for (const entry of value) {
    const digest = normalizeAssistantContractFingerprint(entry)
    if (digest) {
      unique.add(digest)
      if (unique.size >= 32) {
        break
      }
    }
  }
  return [...unique].sort()
}
