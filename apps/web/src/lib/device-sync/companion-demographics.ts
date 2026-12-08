import "server-only";

import { companionDemographicsRequestSchema } from "@murphai/contracts";
import { parseHostedBrowserVaultReplicaRef } from "@murphai/hosted-execution/parsers";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { hostedOnboardingError, isHostedOnboardingError } from "../hosted-onboarding/errors";
import { readHostedOnboardingJsonObject } from "../hosted-onboarding/http";
import { requireActiveHostedMemberAuthFromBearerToken } from "../hosted-onboarding/request-auth";
import { readHostedBrowserVaultReplicaState } from "../hosted-workspace/store";
import { submitCompanionMemberAction } from "./companion-member-actions";
import { getPrisma } from "../prisma";

function demographicsError(code: string, httpStatus: number, message: string) {
  return hostedOnboardingError({ code, httpStatus, message, retryable: httpStatus === 503 });
}

async function requireDemographicsConsumer(memberId: string) {
  try {
    const workspace = await readHostedBrowserVaultReplicaState({ userId: memberId });
    const replicaRef = parseHostedBrowserVaultReplicaRef(workspace?.browserVaultReplicaRef ?? null, "Demographics replica");
    if (!replicaRef || (replicaRef.generation ?? 0) < 18) throw new Error("Unavailable");
  } catch {
    throw demographicsError("DEMOGRAPHICS_PROJECTION_UNAVAILABLE", 503, "Saved demographics are temporarily unavailable.");
  }
}

export async function queueCompanionDemographics(request: Request) {
  const prisma = getPrisma();
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request, prisma);
  await assertBrowserVaultMemberAuthority({ memberId: auth.member.id, prisma });
  const body = await readHostedOnboardingJsonObject(request, {
    limitBytes: 1024, tooLargeErrorCode: "DEMOGRAPHICS_INVALID_REQUEST",
    tooLargeErrorMessage: "The demographics request is too large.",
  });
  const parsed = companionDemographicsRequestSchema.safeParse(body);
  if (!parsed.success || new URL(request.url).searchParams.size !== 0) {
    throw demographicsError("DEMOGRAPHICS_INVALID_REQUEST", 400, "Supply a stable action identity, timestamp and demographic fields.");
  }
  const { actionId, requestedAt, ...fields } = parsed.data;
  if (fields.birthYear != null && fields.birthYear > new Date().getUTCFullYear()) {
    throw demographicsError("DEMOGRAPHICS_INVALID_REQUEST", 400, "The demographic fields are invalid.");
  }
  await requireDemographicsConsumer(auth.member.id);
  try {
    return await submitCompanionMemberAction({
      auth, prisma,
      request: { actionId, requestedAt, schemaVersion: 1, action: { kind: "demographics.set", version: 1, patch: fields } },
    });
  } catch (error) {
    if (isHostedOnboardingError(error) && [401, 403, 409].includes(error.httpStatus)) throw error;
    throw demographicsError("DEMOGRAPHICS_SAVE_UNAVAILABLE", 503, "Saving demographics is temporarily unavailable.");
  }
}
