import { appleClinicalReadSchema } from "@murphai/hosted-execution/clinical-records";
import { readRuntimeAppleBatch } from "@/src/lib/clinical-records/apple-runtime";
import { invalidAppleCallback, readAppleRuntimeRequest } from "@/src/lib/clinical-records/apple-runtime-http";
import { clinicalJsonOk, withClinicalJsonError } from "@/src/lib/clinical-records/http";

export const POST = withClinicalJsonError(async (request: Request) => {
  const { fence, body } = await readAppleRuntimeRequest(request);
  const parsed = appleClinicalReadSchema.safeParse(body);
  if (!parsed.success) throw invalidAppleCallback();
  return clinicalJsonOk(await readRuntimeAppleBatch(fence, parsed.data));
});
