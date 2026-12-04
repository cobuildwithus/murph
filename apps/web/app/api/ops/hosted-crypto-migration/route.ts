import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { jsonOk, readHostedOnboardingJsonObject, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { requireHostedOpsRequestAccess } from "@/src/lib/hosted-ops/access";
import { readHostedCryptoMigrationStatus, runHostedCryptoMigrationOperation } from "@/src/lib/hosted-ops/hosted-crypto-migration";
import { migrationRequest } from "@/src/lib/hosted-ops/hosted-crypto-migration-contract";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const revalidate = 0;
export const maxDuration = 300;

// Provider and database errors can contain envelope JSON or identifiers.
function migrationFailed(): never {
  throw new Error("Hosted crypto migration failed.");
}

export const GET = withJsonError(async (request: Request) => {
  await requireHostedOpsRequestAccess(request);
  return jsonOk(await readHostedCryptoMigrationStatus().catch(migrationFailed));
});

export const POST = withJsonError(async (request: Request) => {
  await requireHostedOpsRequestAccess(request, { requireMutationOrigin: true });
  const body = await readHostedOnboardingJsonObject(request, {
    limitBytes: 4096, tooLargeErrorCode: "REQUEST_BODY_TOO_LARGE", tooLargeErrorMessage: "Request body too large.",
  });
  const parsed = migrationRequest.safeParse(body);
  if (!parsed.success) {
    throw hostedOnboardingError({ code: "INVALID_REQUEST", httpStatus: 400, message: "Invalid crypto migration request." });
  }
  return jsonOk(await runHostedCryptoMigrationOperation(parsed.data).catch(migrationFailed));
});
