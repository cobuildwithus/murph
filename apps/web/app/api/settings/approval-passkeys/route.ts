import { requireHostedAppSessionFromRequest } from "@/src/lib/hosted-onboarding/app-session";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { getPrisma } from "@/src/lib/prisma";
import { readHostedSecureApprovalStatus } from "@/src/lib/sensitive-actions/secure-approval-status";

import { isInitialApprovalEnrollmentEligible } from "@/src/lib/sensitive-actions/initial-passkey-enrollment";

export const GET = withJsonError(async (request: Request) => {
  const session = await requireHostedAppSessionFromRequest(request);
  const prisma = getPrisma();
  const status = await readHostedSecureApprovalStatus({ memberId: session.member.id, prisma });
  return jsonOk({
    configured: status.method === "passkey",
    initialEnrollmentAllowed: await isInitialApprovalEnrollmentEligible(prisma, session, status),
  });
});
