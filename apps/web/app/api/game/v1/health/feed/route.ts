import { isVercelCronRequest } from "@/src/lib/hosted-execution/vercel-cron";
import { healthRecordCapability } from "@/src/lib/health-wins/flag";
import { withHealthRoute } from "@/src/lib/health-wins/http";
import { readHealthFeed, warmHealthFeed } from "@/src/lib/health-wins/read";
import { readHealthPostPageQuery } from "@/src/lib/health-wins/request";
import { jsonOk } from "@/src/lib/hosted-onboarding/http";

// The feed is the app's first read on open, and its first screen's images wait on it. This
// maxDuration, shared only with the feed's card pictures, gives it a function of its own, so
// the app's launch burst to other routes cannot take its instance. Vercel's cron calls each
// minute, which keeps one instance with this route's code loaded and its database pool open.
export const maxDuration = 30;

const read = withHealthRoute(async (request, auth) => {
  const page = await readHealthFeed(auth, readHealthPostPageQuery(request));
  return jsonOk({ ...page, record: healthRecordCapability(auth.member.id) });
});

export async function GET(request: Request) {
  if (!isVercelCronRequest(request)) return read(request);
  await warmHealthFeed();
  return new Response(null, { status: 204 });
}
