import * as z from "@murphai/contracts/zod-runtime";
import { hostedAuthRateLimitStorage } from "@/src/lib/better-auth/rate-limit";
import { withGameRuleErrors } from "@/src/lib/game/http/errors";
import { normalizeGameText } from "@/src/lib/game/text";
import { quoteTimeTask } from "@/src/lib/health-time/read";
import { withHealthRoute } from "@/src/lib/health-wins/http";
import { readHealthBody } from "@/src/lib/health-wins/request";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { getPrisma } from "@/src/lib/prisma";

const body = z.strictObject({ text: z.string() });

export const POST = withHealthRoute(async (request, auth) => {
  const budget = await hostedAuthRateLimitStorage(getPrisma()).consume(`health-time-quote:member:${auth.member.id}`, { max: 60, window: 60 });
  if (!budget.allowed) throw hostedOnboardingError({
    code: "HEALTH_TIME_429", httpStatus: 429, retryable: true, message: "Please wait a minute and try again.",
  });
  const input = await readHealthBody(request, body);
  const text = await withGameRuleErrors(async () => normalizeGameText(input.text, "Task"));
  return Response.json({ amount: await quoteTimeTask(auth, text, request.signal) });
});
