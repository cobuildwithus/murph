import { hostedAuthRateLimitStorage } from "@/src/lib/better-auth/rate-limit";
import { readTime } from "@/src/lib/health-time/read";
import { assertHealthTimeEnabled } from "@/src/lib/health-wins/flag";
import { withHealthRoute } from "@/src/lib/health-wins/http";
import { assertPrivateHealthAuthority, withInputAuthority } from "@/src/lib/health-wins/input-authority";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { getPrisma } from "@/src/lib/prisma";

export const GET = withHealthRoute(async (request, auth) => {
  const memberId = auth.member.id;
  assertHealthTimeEnabled(memberId);
  const budget = await hostedAuthRateLimitStorage(getPrisma()).consume(`health-time:member:${memberId}`, { max: 60, window: 60 });
  if (!budget.allowed) throw hostedOnboardingError({
    code: "HEALTH_TIME_429", httpStatus: 429, retryable: true, message: "Please wait a minute and try again.",
  });
  const summary = await withInputAuthority(async () => {
    assertHealthTimeEnabled(memberId);
    await assertPrivateHealthAuthority(auth);
  }, () => readTime(memberId, {}, request.signal));
  return Response.json(summary);
});
