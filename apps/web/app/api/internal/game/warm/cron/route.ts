import { requireVercelCronRequest } from "@/src/lib/hosted-execution/vercel-cron";
import { withJsonError } from "@/src/lib/hosted-onboarding/http";

// Vercel stops this app's function instances after a minute or two without
// requests, and the companion app's next open then waits about 4 s for fresh
// ones before its feed answers. A call each minute keeps one instance ready.
// It shares the app routes' function config, reads nothing and writes nothing.
export const GET = withJsonError(async (request: Request) => {
  requireVercelCronRequest(request);
  return new Response(null, { status: 204 });
});
