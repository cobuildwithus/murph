import { RequestBodyTooLargeError, RequestInputError } from "@murphai/hosted-execution/request-input";
import { searchCompanionProviders } from "@/src/lib/clinical-records/companion-provider-search";
import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { readLocationCell, readNetworkLocality } from "@/src/lib/clinical-records/provider-search-input";
import { requireActiveHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";
import { readJsonObject } from "@/src/lib/http";

const SEARCH_FIELDS = new Set(["near", "providerId", "query"]);

export const POST = withClinicalJsonError(async (request: Request) => {
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request);
  const body = await readJsonObject(request, { limitBytes: 4096 }).catch((error: unknown) => {
    if (error instanceof RequestBodyTooLargeError) throw new RequestInputError("Invalid provider search.");
    throw error;
  });
  // A link from Murph sends only its provider id, so an absent query is an empty one.
  const { query = "", providerId } = body;
  if (typeof query !== "string" || query.length > 120 || Object.keys(body).some(key => !SEARCH_FIELDS.has(key))
    || (providerId !== undefined && (typeof providerId !== "string" || providerId.length > 100))) {
    throw new RequestInputError("Invalid provider search.");
  }
  const near = readLocationCell(body.near);
  const locality = !query.trim() && !near ? readNetworkLocality(request.headers) : null;
  return clinicalJsonOk(await searchCompanionProviders({ query, near, locality, providerId }, auth.member.id));
});

export async function GET(): Promise<Response> {
  return Response.json({ error: { code: "METHOD_NOT_ALLOWED", message: "Provider search only allows POST." } }, {
    headers: { Allow: "POST", "Cache-Control": "no-store" }, status: 405,
  });
}
