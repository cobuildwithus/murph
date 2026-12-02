import { RequestBodyTooLargeError, RequestInputError } from "@murphai/hosted-execution/request-input";
import {
  CLINICAL_PROVIDER_SEARCH_SOURCE_SYSTEMS,
  clinicalProviderPlaceLabels,
  type ClinicalProviderSearchResultContract,
} from "@/src/lib/clinical-records/client-contracts";
import { ALL_DOCTOR_SOURCE_SYSTEMS, searchClinicalDoctors } from "@/src/lib/clinical-records/doctor-search";
import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { searchClinicalProviderDirectory } from "@/src/lib/clinical-records/provider-directory-store";
import { clinicalLogoPath } from "@/src/lib/clinical-records/provider-logos";
import { readLocationCell, readNetworkLocality } from "@/src/lib/clinical-records/provider-search-input";
import { requireActiveHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";
import { readJsonObject } from "@/src/lib/http";

function discoveryPlace(provider: ClinicalProviderSearchResultContract): string {
  const facility = provider.matchedFacility;
  if (!facility) return "";
  const miles = facility.approximateDistanceMiles;
  if (miles === undefined) return [facility.city, facility.state].filter(Boolean).join(", ");
  return [facility.city ?? facility.state, miles < 1 ? "less than 1 mi" : `${miles} mi`].filter(Boolean).join(" · ");
}

export const POST = withClinicalJsonError(async (request: Request) => {
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request);
  const body = await readJsonObject(request, { limitBytes: 4096 }).catch((error: unknown) => {
    if (error instanceof RequestBodyTooLargeError) throw new RequestInputError("Invalid provider search.");
    throw error;
  });
  const { query } = body;
  if (typeof query !== "string" || query.length > 120 || Object.keys(body).some(key => key !== "query" && key !== "near")) {
    throw new RequestInputError("Invalid provider search.");
  }
  const near = readLocationCell(body.near);
  const discovery = !query.trim();
  const locality = discovery && !near ? readNetworkLocality(request.headers) : null;
  if (discovery && !near && !locality) return clinicalJsonOk({ doctors: [], providers: [] });

  // The app projection carries no vendor field, so it accepts every server-enabled source.
  const [{ providers }, doctors] = await Promise.all([
    searchClinicalProviderDirectory(
      locality ? { locality, includeDistance: false } : { query, near, includeDistance: true },
      auth.member.id,
      [...CLINICAL_PROVIDER_SEARCH_SOURCE_SYSTEMS, "athena-fhir"],
    ),
    discovery
      ? Promise.resolve([])
      : searchClinicalDoctors({ query, near }, { memberId: auth.member.id, sourceSystems: ALL_DOCTOR_SOURCE_SYSTEMS }),
  ]);
  return clinicalJsonOk({
    doctors,
    providers: providers.map(provider => ({
      id: provider.id,
      name: provider.brandName,
      place: discovery ? discoveryPlace(provider) : clinicalProviderPlaceLabels(provider).join(" · "),
      matchedFacility: provider.matchedFacility,
      sharedPlaces: provider.sharedPlaces,
      possiblyIncludedThrough: provider.possiblyIncludedThrough,
      logoPath: clinicalLogoPath(provider.id, provider.brandName),
    })),
  });
});

export async function GET(): Promise<Response> {
  return Response.json({ error: { code: "METHOD_NOT_ALLOWED", message: "Provider search only allows POST." } }, {
    headers: { Allow: "POST", "Cache-Control": "no-store" }, status: 405,
  });
}
