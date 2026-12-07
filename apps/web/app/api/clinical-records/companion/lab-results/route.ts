import { sendCompanionLabFile } from "@/src/lib/clinical-records/lab-file-upload";
import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireActiveHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";
import { assertHostedHistoricalLaunchConsentGranted } from "@/src/lib/legal/consent";
import { getPrisma } from "@/src/lib/prisma";

/** Raw PDF or photo body; 202 once Murph has it. Murph texts the member when it's read. */
export const POST = withClinicalJsonError(async (request: Request) => {
  const prisma = getPrisma();
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request, prisma);
  await assertHostedHistoricalLaunchConsentGranted({ memberId: auth.member.id, prisma });
  return clinicalJsonOk(await sendCompanionLabFile({ auth, prisma, request }), 202);
});
