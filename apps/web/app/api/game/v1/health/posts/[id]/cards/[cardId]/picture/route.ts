import { withHealthRoute } from "@/src/lib/health-wins/http";
import { visiblePostCardPicture } from "@/src/lib/health-wins/pictures/post";
import { healthPostCardId, healthRowId } from "@/src/lib/health-wins/request";

export const runtime = "nodejs";
export const maxDuration = 30;

export const GET = withHealthRoute(async (request, auth, context: { params: Promise<{ id: string; cardId: string }> }) => {
  const postId = await healthRowId(context);
  const cardId = await healthPostCardId(context);
  return visiblePostCardPicture(auth, postId, cardId, request.signal);
});
