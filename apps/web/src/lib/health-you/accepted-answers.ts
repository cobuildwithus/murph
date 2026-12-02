import "server-only";
import { parseHostedExecutionWake } from "@murphai/hosted-execution/parsers";
import { decodeHostedMailboxStoredPayloads, HOSTED_MAILBOX_RETENTION_MS, readHostedMailboxWakeByDedupeKey } from "../hosted-mailbox/store";
import { readMemberActionStatus } from "../member-actions/outcome";
import { getPrisma } from "../prisma";
import type { AcceptedAnswer } from "./checkins";

type Receipt = {
  requestId: string;
  hasOutcome: boolean;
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

export async function readAcceptedQuizAnswers(memberId: string, generatedAt: string, now: Date, publishedAnswerIds: string[]): Promise<AcceptedAnswer[]> {
  const prisma = getPrisma();
  // The outcome's insertion time follows checkpointing. Its occurred_at is the
  // earlier vault mutation time. A request can predate several publications
  // while waiting for its turn, so never cut requests off at generatedAt.
  const receipts = await prisma.$queryRaw<Receipt[]>`
    WITH candidates AS MATERIALIZED (
      SELECT r.id, o.id AS outcome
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
    SELECT c.id AS "requestId", c.outcome IS NOT NULL AS "hasOutcome", i.id AS "mailboxItemId",
      i.lane_seq AS "laneSeq", i.kind, i.dedupe_key AS "dedupeKey", i.occurred_at AS "occurredAt",
      i.payload_inline_ciphertext AS "payloadInlineCiphertext", i.payload_schema AS "payloadSchema"
    FROM candidates c JOIN hosted_mailbox_item i ON i.id IN (c.id, c.outcome) AND i.user_id = ${memberId}`;
  if (!receipts.length || new Set(receipts.map(r => r.requestId)).size > maxRequests) return [];

  // The small, versioned quiz request and its outcome always use inline storage.
  // The batch decoder opens all entries with the mailbox's normal member-bound AAD.
  const decoded = await decodeHostedMailboxStoredPayloads({ prisma, entries: receipts.map(row => ({
    ...row, userId: memberId, lane: "system", occurredAt: row.occurredAt.toISOString(),
  })) });
  const requests: { row: Receipt; choice: AcceptedAnswer }[] = [];
  const successful = new Map<string, string>();
  for (const [i, row] of receipts.entries()) {
    if (!decoded[i]) continue;
    const wake = parseHostedExecutionWake(decoded[i]);
    if (wake.userId !== memberId || wake.eventId !== row.dedupeKey || wake.kind !== row.kind) continue;
    if (wake.kind === "member.action.requested") {
      const { action, actionId, requestedAt } = wake.request;
      if (action.kind === "assessment.respond" && action.response.instrument === "you-answer"
        && wake.eventId === `member.action.requested:${actionId}`) {
        requests.push({ row, choice: { id: actionId, requestedAt, answer: action.response.answer } });
      }
    } else if (wake.kind === "member.action.completed" && wake.outcome.status !== "rejected") {
      successful.set(row.requestId, wake.outcome.actionId);
    }
  }
  return requests.filter(({ row, choice }) => !row.hasOutcome || successful.get(row.requestId) === choice.id)
    .map(({ choice }) => choice);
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
