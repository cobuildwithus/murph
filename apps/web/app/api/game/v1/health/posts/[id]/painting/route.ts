import { imageResponse, imageVariant } from "@/src/lib/private-images";
import { withHealthRoute } from "@/src/lib/health-wins/http";
import { readVisiblePostPainting } from "@/src/lib/health-wins/read";
import { healthRowId, type HealthIdContext } from "@/src/lib/health-wins/request";

export const runtime = "nodejs";

/** A run post's painting, for whoever can see the post. */
export const GET = withHealthRoute(async (request, auth, context: HealthIdContext) => {
  return imageResponse(await readVisiblePostPainting(auth, await healthRowId(context), imageVariant(request)));
});
