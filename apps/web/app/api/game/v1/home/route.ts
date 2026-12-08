import { gameRequestTimeZone, hasGameMultiplayer } from "@/src/lib/game/http/capability";
import { isHostedAuthReviewMember } from "@/src/lib/better-auth/review-account";
import { requireGameMemberAuth } from "@/src/lib/game/http/auth";
import { healthRecordCapability, isHealthEnabled } from "@/src/lib/health-wins/flag";
import { withLockedPreviewDeliveries } from "@/src/lib/game/http/media-routes";
import { readHome } from "@/src/lib/game/service";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { getPrisma } from "@/src/lib/prisma";

// `?delivery=signed`: today's locked pictures also come signed, for the app to keep ready.
export const GET = withJsonError(async (request: Request) => {
  const auth = await requireGameMemberAuth(request);
  const memberId = auth.member.id;
  const timeZone = gameRequestTimeZone(request);
  const multiplayer = hasGameMultiplayer(request);
  const [initialHome, reviewMember] = await Promise.all([
    readHome(memberId, multiplayer, auth, timeZone),
    isHostedAuthReviewMember({ memberId, prisma: getPrisma() }),
  ]);
  let home = initialHome;
  if (reviewMember) {
    const [{ refreshAppReviewGameForHome }, { readAppReviewGamePhoto }] = await Promise.all([
      import("@/src/lib/hosted-ops/app-review-game"), import("@/app/app-review-game-photos"),
    ]);
    if (await refreshAppReviewGameForHome({ memberId, homeGameIds: home.games.map(game => game.id), readPhoto: readAppReviewGamePhoto })) {
      home = await readHome(memberId, multiplayer, auth, timeZone);
    }
  }
  const signed = new URL(request.url).searchParams.get("delivery") === "signed";
  return jsonOk({ ok: true, ...(signed ? await withLockedPreviewDeliveries(home, memberId) : home),
    record: healthRecordCapability(),
    ...(isHealthEnabled() && { flags: { health_feed: true } }) });
});
