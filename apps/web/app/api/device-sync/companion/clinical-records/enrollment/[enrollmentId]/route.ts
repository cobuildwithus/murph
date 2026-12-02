import { withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";
import { disableAppleClinical } from "@/src/lib/clinical-records/apple-batches";

export const DELETE = withClinicalJsonError(async (request: Request, context: { params: Promise<{ enrollmentId: string }> }) => {
  const auth = await requireHostedMemberAuthFromBearerToken(request);
  await disableAppleClinical(auth, (await context.params).enrollmentId.toLowerCase());
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
});
