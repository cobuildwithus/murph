import "server-only";
import type { MemoryDemographics, MemoryDemographicsPatch } from "@murphai/contracts";
import { parseHostedExecutionWake } from "@murphai/hosted-execution/parsers";
import { decodeHostedMailboxStoredPayloads, HOSTED_MAILBOX_RETENTION_MS, readHostedMailboxWakeByDedupeKey } from "../hosted-mailbox/store";
import { readMemberActionStatus } from "../member-actions/outcome";
import { getPrisma } from "../prisma";
import type { AcceptedAnswer } from "./checkins";

export type ProjectedDemographics = Pick<
  MemoryDemographics,
  "birthYear" | "birthYearPrecision" | "biologicalSex" | "status"
>;

export type AcceptedDemographicsPatch = {
  id: string;
  requestedAt: string;
  applied: boolean;
  patch: MemoryDemographicsPatch;
};

export type AcceptedYouAdmissions = {
  answers: AcceptedAnswer[];
  demographics: AcceptedDemographicsPatch[];
  hasSettledDemographics: boolean;
};

type Receipt = {
  requestId: string;
  hasOutcome: boolean;
  outcomeCreatedAt?: Date | null;
  mailboxItemId: string;
  laneSeq: bigint;
  dedupeKey: string;
  kind: string;
  occurredAt: Date;
  payloadInlineCiphertext: string;
  payloadSchema: string;
};

// A complete quiz fits in one read. On a larger backlog serve the published view
// until an entire pending set can be scored together.
const maxRequests = 128;

type BirthState = Pick<ProjectedDemographics, "birthYear" | "birthYearPrecision">;

function applyBirthPatch(
  state: BirthState,
  entry: AcceptedDemographicsPatch,
  maxYear: number,
): BirthState | null {
  const { patch, requestedAt, applied } = entry;
  if (patch.birthYear === null || patch.age === null) {
    return { birthYear: null, birthYearPrecision: null };
  }
  if (patch.birthYear !== undefined) {
    if (patch.birthYear > maxYear) return null;
    if (state.birthYearPrecision === "exact" && state.birthYear !== null && state.birthYear !== patch.birthYear && !applied) {
      return null;
    }
    return { birthYear: patch.birthYear, birthYearPrecision: "exact" };
  }
  if (patch.age === undefined) return state;
  const asOfYear = Number(requestedAt.slice(0, 4));
  if (!Number.isInteger(asOfYear)) return null;
  const approx = asOfYear - patch.age;
  if (state.birthYearPrecision !== "exact" || state.birthYear === null) {
    return { birthYear: approx, birthYearPrecision: "approximate" };
  }
  if (state.birthYear === approx || state.birthYear === approx - 1) return state;
  return applied ? { birthYear: approx, birthYearPrecision: "approximate" } : null;
}

/**
 * Overlay accepted demographics edits onto a resolved replica snapshot without
 * contradicting canonical vault rejection rules (for example, a pending birth
 * year edit against an existing exact year that may come from a full DOB).
 */
export function applyAcceptedDemographics(
  base: ProjectedDemographics,
  patches: readonly AcceptedDemographicsPatch[],
  clock: Date,
): { demographics: ProjectedDemographics; changed: boolean } {
  if (patches.length === 0 || base.status !== "resolved") {
    return { demographics: base, changed: false };
  }
  let birth: BirthState = { birthYear: base.birthYear, birthYearPrecision: base.birthYearPrecision };
  let biologicalSex = base.biologicalSex;
  const maxYear = clock.getUTCFullYear();
  for (const entry of patches) {
    const nextBirth = applyBirthPatch(birth, entry, maxYear);
    if (!nextBirth) continue;
    birth = nextBirth;
    if (entry.patch.biologicalSex !== undefined) biologicalSex = entry.patch.biologicalSex;
  }
  const changed = birth.birthYear !== base.birthYear || biologicalSex !== base.biologicalSex;
  return {
    demographics: changed ? { status: "resolved", ...birth, biologicalSex } : base,
    changed,
  };
}

type DecodedAdmissionEntry =
  | { kind: "answer"; row: Receipt; choice: AcceptedAnswer }
  | { kind: "demographics"; row: Receipt; actionId: string; requestedAt: string; patch: MemoryDemographicsPatch }
  | { kind: "outcome"; requestId: string; actionId: string };

function decodeAdmissionRow(memberId: string, row: Receipt, payload: unknown): DecodedAdmissionEntry | null {
  if (!payload) return null;
  const wake = parseHostedExecutionWake(payload);
  if (wake.userId !== memberId || wake.eventId !== row.dedupeKey || wake.kind !== row.kind) return null;
  if (wake.kind === "member.action.completed") {
    return wake.outcome.status !== "rejected"
      ? { kind: "outcome", requestId: row.requestId, actionId: wake.outcome.actionId }
      : null;
  }
  if (wake.kind !== "member.action.requested") return null;
  const { action, actionId, requestedAt } = wake.request;
  if (wake.eventId !== `member.action.requested:${actionId}`) return null;
  if (action.kind === "assessment.respond" && action.response.instrument === "you-answer") {
    return { kind: "answer", row, choice: { id: actionId, requestedAt, answer: action.response.answer } };
  }
  if (action.kind === "demographics.set") {
    return { kind: "demographics", row, actionId, requestedAt, patch: action.patch };
  }
  return null;
}

function summarizeAdmissions(
  entries: readonly DecodedAdmissionEntry[],
  replicaGeneratedAt: string,
): AcceptedYouAdmissions {
  const successful = new Map<string, string>();
  const answers: { row: Receipt; choice: AcceptedAnswer }[] = [];
  const demographicRequests: Extract<DecodedAdmissionEntry, { kind: "demographics" }>[] = [];
  for (const entry of entries) {
    if (entry.kind === "outcome") successful.set(entry.requestId, entry.actionId);
    else if (entry.kind === "answer") answers.push(entry);
    else demographicRequests.push(entry);
  }
  const isAccepted = (row: Receipt, id: string) => !row.hasOutcome || successful.get(row.requestId) === id;
  const replicaGeneratedAtMs = Date.parse(replicaGeneratedAt);
  const demographics: AcceptedDemographicsPatch[] = [];
  let hasSettledDemographics = false;
  demographicRequests.sort((a, b) => (a.row.laneSeq < b.row.laneSeq ? -1 : a.row.laneSeq > b.row.laneSeq ? 1 : 0));
  for (const { row, actionId, requestedAt, patch } of demographicRequests) {
    if (!isAccepted(row, actionId)) continue;
    const settled = row.hasOutcome && row.outcomeCreatedAt && Number.isFinite(replicaGeneratedAtMs)
      && row.outcomeCreatedAt.getTime() < replicaGeneratedAtMs;
    if (settled) hasSettledDemographics = true;
    else demographics.push({ id: actionId, requestedAt, applied: row.hasOutcome, patch });
  }
  return {
    answers: answers.filter(({ row, choice }) => isAccepted(row, choice.id)).map(({ choice }) => choice),
    demographics,
    hasSettledDemographics,
  };
}

export async function readAcceptedYouAdmissions(
  memberId: string,
  generatedAt: string,
  now: Date,
  publishedAnswerIds: string[],
  replicaGeneratedAt = generatedAt,
): Promise<AcceptedYouAdmissions> {
  const empty: AcceptedYouAdmissions = { answers: [], demographics: [], hasSettledDemographics: false };
  const prisma = getPrisma();
  // The outcome's insertion time follows checkpointing. Its occurred_at is the
  // earlier vault mutation time. A request can predate several publications
  // while waiting for its turn, so never cut requests off at generatedAt.
  const receipts = await prisma.$queryRaw<Receipt[]>`
    WITH candidates AS MATERIALIZED (
      SELECT r.id, o.id AS outcome, o.created_at AS "outcomeCreatedAt"
      FROM hosted_mailbox_item r
      LEFT JOIN hosted_mailbox_item o ON o.user_id = r.user_id
        AND o.dedupe_key = 'member.action.completed:' || split_part(r.dedupe_key, ':', 2)
      WHERE r.user_id = ${memberId} AND r.kind = 'member.action.requested' AND r.lane = 'system'
        AND r.created_at > ${new Date(now.getTime() - HOSTED_MAILBOX_RETENTION_MS)}
        AND (r.expires_at IS NULL OR r.expires_at > ${now})
        AND r.content_retired_at IS NULL AND r.payload_inline_ciphertext IS NOT NULL
        AND r.payload_bytes <= 4096
        AND NOT (r.dedupe_key = ANY(${publishedAnswerIds.map(id => `member.action.requested:${id}`)}::text[]))
        AND (o.id IS NULL OR (o.created_at >= ${new Date(generatedAt)} AND o.kind = 'member.action.completed'
          AND o.lane = 'system' AND o.content_retired_at IS NULL AND o.payload_inline_ciphertext IS NOT NULL AND o.payload_bytes <= 4096
          AND (o.expires_at IS NULL OR o.expires_at > ${now})))
      LIMIT ${maxRequests + 1}
    )
    SELECT c.id AS "requestId", c.outcome IS NOT NULL AS "hasOutcome", c."outcomeCreatedAt",
      i.id AS "mailboxItemId", i.lane_seq AS "laneSeq", i.kind, i.dedupe_key AS "dedupeKey",
      i.occurred_at AS "occurredAt", i.payload_inline_ciphertext AS "payloadInlineCiphertext",
      i.payload_schema AS "payloadSchema"
    FROM candidates c JOIN hosted_mailbox_item i ON i.id IN (c.id, c.outcome) AND i.user_id = ${memberId}`;
  if (!receipts.length || new Set(receipts.map(r => r.requestId)).size > maxRequests) return empty;

  // The small, versioned action request and its outcome always use inline storage.
  // The batch decoder opens all entries with the mailbox's normal member-bound AAD.
  const decoded = await decodeHostedMailboxStoredPayloads({ prisma, entries: receipts.map(row => ({
    ...row, userId: memberId, lane: "system", occurredAt: row.occurredAt.toISOString(),
  })) });
  const entries = receipts.flatMap((row, index) => {
    const parsed = decodeAdmissionRow(memberId, row, decoded[index]);
    return parsed ? [parsed] : [];
  });
  return summarizeAdmissions(entries, replicaGeneratedAt);
}

export async function readAcceptedQuizAnswers(memberId: string, generatedAt: string, now: Date, publishedAnswerIds: string[]): Promise<AcceptedAnswer[]> {
  return (await readAcceptedYouAdmissions(memberId, generatedAt, now, publishedAnswerIds)).answers;
}

/**
 * A Combine the member submitted that the vault may not have published yet: their own request,
 * still in mailbox retention, with no rejected outcome.
 */
export async function readAcceptedCombine(memberId: string, actionId: string) {
  const prisma = getPrisma();
  const wake = await readHostedMailboxWakeByDedupeKey({ dedupeKey: `member.action.requested:${actionId}`, prisma, userId: memberId });
  if (wake?.kind !== "member.action.requested" || wake.userId !== memberId || wake.request.actionId !== actionId) return null;
  const { action } = wake.request;
  if (action.kind !== "assessment.respond" || action.response.instrument !== "combine") return null;
  const status = await readMemberActionStatus({ actionId, memberId, prisma });
  return status.status === "rejected" ? null : action.response;
}
