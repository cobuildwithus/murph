import { requireHostedOpsRequestAccess } from "@/src/lib/hosted-ops/access";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { jsonOk, readHostedOnboardingJsonObject, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { migrateMedalImages } from "@/src/lib/game/progress/image-migration";
import { migrateHealthImages } from "@/src/lib/health-wins/image-migration";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const revalidate = 0;

export const POST = withJsonError(async (request: Request) => {
  await requireHostedOpsRequestAccess(request, { requireMutationOrigin: true });
  const body = await readHostedOnboardingJsonObject(request, {
    limitBytes: 1024,
    tooLargeErrorCode: "HOSTED_OPS_IMAGE_MIGRATION_REQUEST_TOO_LARGE",
    tooLargeErrorMessage: "Image migration request is too large.",
  });
  const memberId = typeof body.memberId === "string" ? body.memberId.trim() : "";
  if (Object.keys(body).some(key => key !== "memberId") || !/^[A-Za-z0-9_-]{1,128}$/u.test(memberId)) {
    throw hostedOnboardingError({ code: "HOSTED_OPS_IMAGE_MIGRATION_INVALID", httpStatus: 400, message: "Give one member id." });
  }
  return jsonOk({ ...await migrateHealthImages(memberId), ...await migrateMedalImages(memberId) });
});
