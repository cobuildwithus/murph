import {
  requireHostedCloudflareCallbackRequest,
} from "@/src/lib/hosted-execution/cloudflare-callback-auth";
import { readHostedWorkspaceStartPayload } from "@/src/lib/hosted-workspace/read-response";
import { runWithHostedWorkspaceReadTiming } from "@/src/lib/hosted-workspace/read-timing";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";

const HOSTED_WORKSPACE_READ_CALLBACK_BODY_LIMIT_BYTES = 0;

// Admission policy for workspace reads lives in the mode-aware runtime owner
// (`runtime-reconciliation-facts.ts` blocks inactive members from default
// processing and confines them to `inbox_media_retention` dispatch). Repeating
// the active-entitlement check here would block the retention run that the
// owner just authorized, leaving raw inbox media past the 14-day retention.
export const GET = withJsonError((request: Request) => runWithHostedWorkspaceReadTiming(request, async (timing) => {
  const userId = await timing.measure("authentication", () => requireHostedCloudflareCallbackRequest(request, {
    maxBodyBytes: HOSTED_WORKSPACE_READ_CALLBACK_BODY_LIMIT_BYTES,
  }));
  timing.authenticated();
  const { workspaceRead } = await readHostedWorkspaceStartPayload({
    timing,
    userId,
  });

  return timing.measure("response", () => jsonOk(workspaceRead));
}));
