import { lookupClinicalDoctor } from "@/src/lib/clinical-records/doctor-context-dev";
import { ALL_DOCTOR_SOURCE_SYSTEMS } from "@/src/lib/clinical-records/doctor-search";
import { readDoctorLookupInput, doctorLookupGet } from "@/src/lib/clinical-records/doctor-lookup-input";
import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireActiveHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";

export const GET = doctorLookupGet;
export const POST = withClinicalJsonError(async (request: Request) => {
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request);
  return clinicalJsonOk(await lookupClinicalDoctor(await readDoctorLookupInput(request), {
    memberId: auth.member.id, sourceSystems: ALL_DOCTOR_SOURCE_SYSTEMS,
  }));
});
