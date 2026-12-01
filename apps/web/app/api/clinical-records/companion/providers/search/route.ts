import { readLocationCell } from "@/src/lib/clinical-records/provider-search-input";
import { CLINICAL_PROVIDER_SEARCH_SOURCE_SYSTEMS, clinicalProviderPlaceLabels } from "@/src/lib/clinical-records/client-contracts";
import { readJsonObject } from "@/src/lib/http";
import { RequestInputError } from "@murphai/hosted-execution/request-input";
import { clinicalLogoPath } from "@/src/lib/clinical-records/provider-logos";
import { searchClinicalProviderDirectory } from "@/src/lib/clinical-records/provider-directory-store";
import { searchClinicalDoctors, ALL_DOCTOR_SOURCE_SYSTEMS } from "@/src/lib/clinical-records/doctor-search";
import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireActiveHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";

export const POST = withClinicalJsonError(async (request: Request) => {
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request);
  const body = await readJsonObject(request, { limitBytes: 4096 });
  if (Object.keys(body).some(key => key !== "query" && key !== "near")) throw new RequestInputError("Invalid provider search.");
  const { query, near } = body;
  if (typeof query !== "string" || query.length > 120) throw new RequestInputError("Invalid provider search.");
  const nearCell = readLocationCell(near);
  // The app projection carries no vendor field, so it accepts every server-enabled source.
  const [{ providers }, doctors] = await Promise.all([
    searchClinicalProviderDirectory({ query, near: nearCell, includeDistance: true },
      auth.member.id, [...CLINICAL_PROVIDER_SEARCH_SOURCE_SYSTEMS, "athena-fhir"]),
    searchClinicalDoctors({ query, near: nearCell }, { memberId: auth.member.id, sourceSystems: ALL_DOCTOR_SOURCE_SYSTEMS }),
  ]);
  return clinicalJsonOk({ doctors, providers: providers.map(provider => ({
    id: provider.id, name: provider.brandName, place: clinicalProviderPlaceLabels(provider).join(" · "),
    matchedFacility: provider.matchedFacility, sharedPlaces: provider.sharedPlaces,
    possiblyIncludedThrough: provider.possiblyIncludedThrough, logoPath: clinicalLogoPath(provider.id, provider.brandName),
  })) });
});

export async function GET(): Promise<Response> {
  return Response.json({ error: { code: "METHOD_NOT_ALLOWED", message: "Provider search only allows POST." } }, {
    headers: { Allow: "POST", "Cache-Control": "no-store" }, status: 405,
  });
}
