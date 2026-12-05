import "server-only";
import type { MemoryDemographicsPatch, MemoryDemographicsProjection } from "@murphai/contracts";
import { readHostedMailboxWakeByDedupeKey } from "../hosted-mailbox/store";
import { readMemberActionStatus } from "../member-actions/outcome";
import { readPendingMemberActions } from "../member-actions/pending";
import { getPrisma } from "../prisma";
import type { AcceptedAnswer } from "./checkins";

export type ProjectedDemographics = MemoryDemographicsProjection;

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
  maxPendingSeq?: string;
};

export async function readAcceptedYouAdmissions(
  memberId: string,
  generatedAt: string,
  now: Date,
  publishedAnswerIds: string[],
  replicaGeneratedAt = generatedAt,
  memberActionsThrough?: string,
): Promise<AcceptedYouAdmissions> {
  const pending = await readPendingMemberActions(
    memberId,
    {
      excludeActionIds: publishedAnswerIds,
      memberActionsThrough,
      replicaGeneratedAt,
      since: generatedAt,
    },
    now,
  );
  return {
    answers: [...pending.quizAnswers],
    demographics: pending.demographics.map(({ id, requestedAt, applied, patch }) => ({
      id,
      requestedAt,
      applied,
      patch,
    })),
    hasSettledDemographics: pending.hasSettledDemographics,
    maxPendingSeq: pending.maxPendingSeq,
  };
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
