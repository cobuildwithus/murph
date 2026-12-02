import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireActiveHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";
import * as z from "@murphai/contracts/zod-runtime";
import { getAppleClinicalReceipt } from "@/src/lib/clinical-records/apple-batches";
import { clinicalRecordsError } from "@/src/lib/clinical-records/errors";

export const GET = withClinicalJsonError(async (request: Request, context: { params: Promise<{ batchId: string }> }) => {
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request);
  const id = z.string().uuidv4().safeParse((await context.params).batchId);
  if (!id.success) throw clinicalRecordsError({ code: "BATCH_NOT_FOUND", httpStatus: 404, message: "Clinical batch was not found." });
  return clinicalJsonOk(await getAppleClinicalReceipt(auth, id.data.toLowerCase()));
});
