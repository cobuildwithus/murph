import { gameHttpError } from "@/src/lib/game/http/errors";
import { readInvitePreview } from "@/src/lib/game/service";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { resolveDecodedRouteParam } from "@/src/lib/http";
import { quoteTimeTask } from "@/src/lib/health-time/read";
import { isHostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { requireGameMemberAuth } from "@/src/lib/game/http/auth";
import { gameRequestTimeZone, hasGameMultiplayer } from "@/src/lib/game/http/capability";

// No sign-in: the invitee opens this before they have an account.
export const GET = withJsonError(async (
  request: Request,
  context: { params: Promise<{ token: string }> },
) => {
  const token = await resolveDecodedRouteParam(context.params, "token");
  const auth = request.headers.has("authorization") ? await requireGameMemberAuth(request) : undefined;
  const preview = await readInvitePreview(token, hasGameMultiplayer(request), auth?.member.id, gameRequestTimeZone(request));
  if (!preview) throw gameHttpError("INVITE_NOT_FOUND", 404, "That invite isn't available.");
  if (auth && preview.status === "open" && preview.yourTask && preview.terms.checkInKind !== "heart_rate") {
    const game = preview.lengthDays ? { schedule: preview.terms.schedule, lengthDays: preview.lengthDays } : undefined;
    const amount = await quoteTimeTask(auth, preview.yourTask, request.signal, game).catch((error: unknown) => {
      if (isHostedOnboardingError(error) && error.httpStatus === 401) throw error;
      return null;
    });
    if (amount !== null) preview.yourTime = { amount };
  }
  return jsonOk({ ok: true, preview }, 200, { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" });
});
