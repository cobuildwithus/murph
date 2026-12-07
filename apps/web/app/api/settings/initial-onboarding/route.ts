import { getPrisma } from "@/src/lib/prisma";
import { requireActiveHostedAppSessionFromRequest } from
  "@/src/lib/hosted-onboarding/app-session";
import { assertHostedOnboardingMutationOrigin } from
  "@/src/lib/hosted-onboarding/csrf";
import { assertHostedMemberNotSuspended } from
  "@/src/lib/hosted-onboarding/entitlement";
import {
  jsonOk,
  readHostedOnboardingJsonObject,
  withJsonError,
} from "@/src/lib/hosted-onboarding/http";
import {
  parseHostedInitialOnboardingCompletionRequest,
} from "@/src/lib/hosted-onboarding/initial-onboarding";
import { completeHostedInitialOnboarding } from "@/src/lib/hosted-onboarding/initial-onboarding-completion";

const INITIAL_ONBOARDING_BODY_LIMIT_BYTES = 1_024;

export const POST = withJsonError(async (request: Request) => {
  assertHostedOnboardingMutationOrigin(request);
  const auth = await requireActiveHostedAppSessionFromRequest(request);
  assertHostedMemberNotSuspended(auth.member);
  const completion = parseHostedInitialOnboardingCompletionRequest(
    await readHostedOnboardingJsonObject(request, {
      limitBytes: INITIAL_ONBOARDING_BODY_LIMIT_BYTES,
      tooLargeErrorCode: "INITIAL_ONBOARDING_BODY_TOO_LARGE",
      tooLargeErrorMessage: "Initial onboarding request body is too large.",
    }),
  );
  const prisma = getPrisma();
  const result = await completeHostedInitialOnboarding(prisma, auth.member.id, completion);

  return jsonOk({
    completedNow: result.completedNow,
    preferences: result.preferences,
    status: result.status,
  });
});
