import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { requireActiveHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";
import { APPLE_HEALTH_CLINICAL_BODY_BYTES } from "@murphai/clinical-records/apple-health";
import { RequestBodyTooLargeError } from "@murphai/hosted-execution/request-input";
import { admitAppleClinicalBatch } from "@/src/lib/clinical-records/apple-batches";
import { assertAppleClinicalAuthority } from "@/src/lib/clinical-records/apple-authority";
import { clinicalRecordsError } from "@/src/lib/clinical-records/errors";
import { readRawBodyBuffer } from "@/src/lib/http";
import { getPrisma } from "@/src/lib/prisma";

export const POST = withClinicalJsonError(async (request: Request) => {
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request);
  await assertAppleClinicalAuthority(getPrisma(), auth.member.id);
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw clinicalRecordsError({ code: "INVALID_BATCH", httpStatus: 400, message: "Send a UTF-8 JSON clinical batch." });
  }
  let bytes: Buffer;
  try {
    bytes = await readRawBodyBuffer(request, { limitBytes: APPLE_HEALTH_CLINICAL_BODY_BYTES });
  } catch (error) {
    if (!(error instanceof RequestBodyTooLargeError)) throw error;
    throw clinicalRecordsError({ code: "BODY_TOO_LARGE", httpStatus: 413, message: "Clinical batch exceeds 1 MiB." });
  }
  const receipt = await admitAppleClinicalBatch(auth, bytes);
  return clinicalJsonOk(receipt, receipt.status === "queued" ? 202 : 200);
});
