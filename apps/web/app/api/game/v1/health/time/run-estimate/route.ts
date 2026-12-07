import { readRunEstimate } from "@/src/lib/health-time/read";
import { withHealthRoute } from "@/src/lib/health-wins/http";

export const GET = withHealthRoute(async (request, auth) =>
  Response.json({ points: await readRunEstimate(auth, request.signal) }));
