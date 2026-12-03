import { drainCommitmentTexts } from "@/src/lib/health-you/commitments/reminders";
import { requireVercelCronRequest } from "@/src/lib/hosted-execution/vercel-cron";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";

export const maxDuration = 60;

export const GET = withJsonError(async (request: Request) => {
  requireVercelCronRequest(request);
  const summary = await drainCommitmentTexts(request.signal);
  if (summary.queued || summary.errors) console.info("Weekly goal text sweep finished.", summary);
  return jsonOk(summary);
});
