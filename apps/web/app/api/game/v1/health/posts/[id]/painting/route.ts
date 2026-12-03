import { healthImageResponse, healthImageVariant } from "@/src/lib/health-wins/image-response";
import { withHealthRoute } from "@/src/lib/health-wins/http";
import { readVisiblePostPainting } from "@/src/lib/health-wins/read";
import { healthRowId, type HealthIdContext } from "@/src/lib/health-wins/request";

export const runtime = "nodejs";

/** A run post's painting, for whoever can see the post. */
export const GET = withHealthRoute(async (request, auth, context: HealthIdContext) => {
  return healthImageResponse(await readVisiblePostPainting(auth, await healthRowId(context), healthImageVariant(request)));
});
