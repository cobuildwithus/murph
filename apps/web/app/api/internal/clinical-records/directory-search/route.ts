import { hostedClinicalRecordsDirectorySearchRequestSchema } from "@murphai/hosted-execution/clinical-records";

import { searchClinicalRecordsDirectoryForAssistant } from "@/src/lib/clinical-records/companion-provider-search";
import { clinicalRecordsError } from "@/src/lib/clinical-records/errors";
import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireClinicalRecordsRuntimeWriteFence } from "@/src/lib/clinical-records/runtime-write-fence";
import { requireHostedCloudflareCallbackRequest } from "@/src/lib/hosted-execution/cloudflare-callback-auth";
import { requireHostedRuntimeActiveAccess } from "@/src/lib/hosted-mailbox/runtime-access";
import { readJsonObject } from "@/src/lib/http";

const MAX_BODY_BYTES = 4 * 1_024;

export async function GET(): Promise<Response> {
  return Response.json({ error: { code: "METHOD_NOT_ALLOWED", message: "This route only allows POST." } }, {
    headers: { Allow: "POST", "Cache-Control": "no-store" },
    status: 405,
  });
}

/** Murph's records directory search: the app's Find search for the member the runtime fence binds. */
export const POST = withClinicalJsonError(async (request: Request) => {
  requireClinicalRecordsRuntimeWriteFence(request);
  const memberId = await requireHostedCloudflareCallbackRequest(request, { maxBodyBytes: MAX_BODY_BYTES });
  await requireHostedRuntimeActiveAccess(memberId, {
    code: "CLINICAL_RECORD_RUNTIME_MEMBER_INACTIVE",
    message: "Clinical Records runtime access is inactive.",
  });
  const parsed = hostedClinicalRecordsDirectorySearchRequestSchema.safeParse(
    await readJsonObject(request, { limitBytes: MAX_BODY_BYTES }),
  );
  if (!parsed.success) {
    throw clinicalRecordsError({
      code: "CLINICAL_RECORD_DIRECTORY_SEARCH_INVALID",
      httpStatus: 400,
      message: "Clinical Records directory search is invalid.",
    });
  }
  return clinicalJsonOk({ matches: await searchClinicalRecordsDirectoryForAssistant(parsed.data.query, memberId), ok: true });
});
