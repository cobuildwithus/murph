import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireActiveHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";
import { enrollAppleClinical } from "@/src/lib/clinical-records/apple-batches";
import { clinicalRecordsError } from "@/src/lib/clinical-records/errors";
import { readJsonObject } from "@/src/lib/http";

export const POST = withClinicalJsonError(async (request: Request) => {
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request);
  if (Object.keys(await readJsonObject(request, { limitBytes: 256 })).length) throw clinicalRecordsError({
    code: "INVALID_ENROLLMENT", httpStatus: 400, message: "Send an empty enrollment object." });
  return clinicalJsonOk(await enrollAppleClinical(auth));
});
