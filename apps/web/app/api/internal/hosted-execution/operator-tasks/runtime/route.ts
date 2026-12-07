import { parseInput } from "@murphai/hosted-execution/request-input";
import {
  parseHostedOperatorTaskControlRequest,
} from "@murphai/hosted-execution";

import {
  requireHostedCloudflareCallbackJsonRequest,
} from "@/src/lib/hosted-execution/cloudflare-callback-auth";
import {
  handleHostedOperatorMessageControl,
} from "@/src/lib/hosted-ops/operator-task";
import { requireJsonObject } from "@/src/lib/http";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";

const BODY_LIMIT_BYTES = 8 * 1_024;

export const POST = withJsonError(async (request: Request) => {
  const { payload, userId: boundRuntimeMemberId } = await requireHostedCloudflareCallbackJsonRequest(
    request,
    { maxBodyBytes: BODY_LIMIT_BYTES },
  );
  return jsonOk(await handleHostedOperatorMessageControl({
    boundRuntimeMemberId,
    request: parseInput(
      requireJsonObject(payload),
      parseHostedOperatorTaskControlRequest,
    ),
  }));
});
