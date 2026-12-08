import { Prisma, type HostedRuntimeOwner as StoredHostedRuntimeOwner } from "@prisma/client";

export type HostedRuntimeOwner = StoredHostedRuntimeOwner;

export interface HostedRuntimeIdentity {
  userId: string;
  attemptId: string;
  generation: string;
}

/** Retirement disposition for one exact attempt and generation. Retiring is warm
 * with completedAt and cold without it; read phase first because idle rows keep
 * a historical completedAt. Warm may become cold, which clears completedAt so a
 * delayed warm release loses. Cold never becomes warm: its stop may still be in
 * flight and would interrupt a successor reusing the slot. Warm cannot veto
 * destruction: a completed child with a lost outer response still needs a stop
 * to clear its native fence. */
export const COLD_RETIREMENT = {
  phase: "retiring",
  completedAt: null,
  platformAiUsageAllowed: false,
} as const;
export const WARM_RETIREMENT = {
  phase: "retiring",
  completedAt: { not: null },
} as const;

export const runtimeOwnerColumns = Prisma.sql`
  owner.user_id AS "userId", owner.generation, owner.attempt_id AS "attemptId", owner.phase,
  owner.processing_mode AS "processingMode", owner.allocation_id AS "allocationId",
  owner.apple_clinical_enrollment_id AS "appleClinicalEnrollmentId",
  owner.runner_container_name AS "runnerContainerName", owner.workspace_version AS "workspaceVersion",
  owner.provider_egress_token_hash AS "providerEgressTokenHash",
  owner.platform_ai_usage_allowed AS "platformAiUsageAllowed", owner.started_at AS "startedAt",
  owner.allowance_beneficiary_member_id AS "allowanceBeneficiaryMemberId",
  owner.start_debt_until AS "startDebtUntil",
  owner.accepted_at AS "acceptedAt", owner.completed_at AS "completedAt",
  owner.failure_count AS "failureCount", owner.last_error_code AS "lastErrorCode", owner.updated_at AS "updatedAt"
`;

export function identityWhere(identity: HostedRuntimeIdentity) {
  return {
    userId: identity.userId,
    attemptId: identity.attemptId,
    generation: BigInt(identity.generation),
  };
}

export async function lockHostedRuntimeOwnerRowTx(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<HostedRuntimeOwner | null> {
  const owners = await tx.$queryRaw<HostedRuntimeOwner[]>`
    SELECT ${runtimeOwnerColumns}
    FROM hosted_runtime_owner AS owner WHERE owner.user_id = ${userId} FOR UPDATE
  `;
  return owners[0] ?? null;
}

export async function retireHostedRuntimeTx(
  tx: Prisma.TransactionClient,
  input: { identity: HostedRuntimeIdentity; completed?: boolean },
): Promise<boolean> {
  const exact = identityWhere(input.identity);
  if (!input.completed) {
    const retired = await tx.hostedRuntimeOwner.updateMany({
      where: { ...exact, phase: { in: ["starting", "active", "retiring"] } },
      data: COLD_RETIREMENT,
    });
    return retired.count === 1;
  }
  const entered = await tx.hostedRuntimeOwner.updateMany({
    where: { ...exact, phase: { in: ["starting", "active"] } },
    data: { phase: "retiring", completedAt: new Date(), platformAiUsageAllowed: false },
  });
  return entered.count === 1
    || await tx.hostedRuntimeOwner.count({ where: { ...exact, ...WARM_RETIREMENT } }) === 1;
}
