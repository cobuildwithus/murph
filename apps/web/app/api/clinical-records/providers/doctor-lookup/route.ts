import { CLINICAL_PROVIDER_SEARCH_SOURCE_SYSTEMS, CLINICAL_PROVIDER_SEARCH_SOURCES_HEADER } from "@/src/lib/clinical-records/client-contracts";
import { lookupClinicalDoctor } from "@/src/lib/clinical-records/doctor-context-dev";
import { readDoctorLookupInput, doctorLookupGet } from "@/src/lib/clinical-records/doctor-lookup-input";
import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireActiveHostedAppSessionFromRequest } from "@/src/lib/hosted-onboarding/app-session";
import { assertHostedOnboardingMutationOrigin } from "@/src/lib/hosted-onboarding/csrf";

export const GET = doctorLookupGet;
export const POST = withClinicalJsonError(async (request: Request) => {
  assertHostedOnboardingMutationOrigin(request);
  const auth = await requireActiveHostedAppSessionFromRequest(request);
  const input = await readDoctorLookupInput(request);
  const advertised = new Set((request.headers.get(CLINICAL_PROVIDER_SEARCH_SOURCES_HEADER) ?? "").split(",").map(value => value.trim()));
  const sourceSystems = CLINICAL_PROVIDER_SEARCH_SOURCE_SYSTEMS.filter(source => source === "epic-fhir" || advertised.has(source));
  return clinicalJsonOk(await lookupClinicalDoctor(input, { memberId: auth.member.id, sourceSystems }));
});
