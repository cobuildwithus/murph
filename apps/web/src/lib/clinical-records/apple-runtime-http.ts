import { requireHostedCloudflareCallbackRequest } from "../hosted-execution/cloudflare-callback-auth";
import { readHostedRuntimeCallbackAuthority } from "../hosted-execution/runtime-write-fence";
import { readJsonObject } from "../http";
import { requireClinicalRecordsRuntimeWriteFence } from "./runtime-write-fence";
import { clinicalRecordsError } from "./errors";

export async function readAppleRuntimeRequest(request: Request) {
  const userId = await requireHostedCloudflareCallbackRequest(request, { maxBodyBytes: 4096, runtimeAuthority: "caller_transaction" });
  const fence = requireClinicalRecordsRuntimeWriteFence(request);
  const signed = readHostedRuntimeCallbackAuthority(request, fence);
  if (!signed) throw clinicalRecordsError({ code: "CLINICAL_RECORD_RUNTIME_WRITE_FENCE_REQUIRED", httpStatus: 401,
    message: "Clinical records require signed runtime authority." });
  return { fence: { ...signed, userId, workspaceVersion: fence.workspaceVersion }, body: await readJsonObject(request, { limitBytes: 4096 }) };
}

export function invalidAppleCallback() {
  return clinicalRecordsError({ code: "INVALID_CLINICAL_CALLBACK", httpStatus: 400, message: "The clinical callback is invalid." });
}
