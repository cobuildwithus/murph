import { doctorOfficeRequestGet, readDoctorOfficeRequestInput, requestClinicalDoctorOffice } from "@/src/lib/clinical-records/doctor-office-requests";
import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireActiveHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";

export const GET = doctorOfficeRequestGet;
export const POST = withClinicalJsonError(async (request: Request) => {
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request);
  return clinicalJsonOk(await requestClinicalDoctorOffice(await readDoctorOfficeRequestInput(request), auth.member.id));
});
