import { withHealthRoute } from "@/src/lib/health-wins/http";
import { readVisiblePostPainting } from "@/src/lib/health-wins/read";
import { healthRowId, type HealthIdContext } from "@/src/lib/health-wins/request";

export const runtime = "nodejs";

/** A run post's painting, as a JPEG, for whoever can see the post. */
export const GET = withHealthRoute(async (_request, auth, context: HealthIdContext) => {
  const bytes = await readVisiblePostPainting(auth, await healthRowId(context));
  try {
    return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/jpeg", "X-Content-Type-Options": "nosniff" } });
  } finally {
    bytes.fill(0);
  }
});
