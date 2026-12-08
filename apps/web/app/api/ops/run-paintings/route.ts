import { after } from "next/server";
import { requireHostedOpsRequestAccess } from "@/src/lib/hosted-ops/access";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { jsonOk, readHostedOnboardingJsonObject, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { paintRunPost, unpaintedRunPosts } from "@/src/lib/health-wins/painting";
import { describeKnownLoggedErrorType } from "@/src/lib/http";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const revalidate = 0;

/**
 * Paints a member's run posts that have none: their five newest live
 * recorded posts that still carry a map. Each goes through the same checks,
 * daily limits and allowance as a new post. Answers how many it started.
 */
export const POST = withJsonError(async (request: Request) => {
  await requireHostedOpsRequestAccess(request, { requireMutationOrigin: true });
  const body = await readHostedOnboardingJsonObject(request, {
    limitBytes: 1024,
    tooLargeErrorCode: "HOSTED_OPS_RUN_PAINTINGS_REQUEST_TOO_LARGE",
    tooLargeErrorMessage: "Run paintings request is too large.",
  });
  const memberId = typeof body.memberId === "string" ? body.memberId.trim() : "";
  if (Object.keys(body).some(key => key !== "memberId") || !/^[A-Za-z0-9_-]{1,128}$/u.test(memberId)) {
    throw hostedOnboardingError({ code: "HOSTED_OPS_RUN_PAINTINGS_INVALID", httpStatus: 400, message: "Give one member id." });
  }
  const runs = await unpaintedRunPosts(memberId);
  if (runs.length) {
    after(() => Promise.all(runs.map(({ postId, route }) => paintRunPost(memberId, postId, route).catch((error: unknown) => {
      console.error("Ops run painting failed.", { errorClass: describeKnownLoggedErrorType(error) });
    }))));
  }
  return jsonOk({ posts: runs.length });
});
