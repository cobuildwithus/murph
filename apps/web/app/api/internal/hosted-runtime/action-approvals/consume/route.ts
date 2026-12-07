import {
  requireHostedCloudflareCallbackJsonRequest,
} from "@/src/lib/hosted-execution/cloudflare-callback-auth";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { requireJsonObject } from "@/src/lib/http";
import { getPrisma } from "@/src/lib/prisma";
import { consumeHostedActionApproval } from "@/src/lib/action-approvals";

const ACTION_APPROVAL_CONSUME_BODY_LIMIT_BYTES = 8 * 1024;

export const POST = withJsonError(async (request: Request) => {
  const { payload, userId: memberId } = await requireHostedCloudflareCallbackJsonRequest(request, {
    maxBodyBytes: ACTION_APPROVAL_CONSUME_BODY_LIMIT_BYTES,
  });

  return jsonOk(await consumeHostedActionApproval({
    memberId,
    prisma: getPrisma(),
    request: requireJsonObject(payload),
  }));
});
