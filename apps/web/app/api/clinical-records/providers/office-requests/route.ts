import { doctorOfficeRequestGet, readDoctorOfficeRequestInput, requestClinicalDoctorOffice } from "@/src/lib/clinical-records/doctor-office-requests";
import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireActiveHostedAppSessionFromRequest } from "@/src/lib/hosted-onboarding/app-session";
import { assertHostedOnboardingMutationOrigin } from "@/src/lib/hosted-onboarding/csrf";

export const GET = doctorOfficeRequestGet;
export const POST = withClinicalJsonError(async (request: Request) => {
  assertHostedOnboardingMutationOrigin(request);
  const auth = await requireActiveHostedAppSessionFromRequest(request);
  return clinicalJsonOk(await requestClinicalDoctorOffice(await readDoctorOfficeRequestInput(request), auth.member.id));
});
