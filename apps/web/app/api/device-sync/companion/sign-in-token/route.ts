import { assertHostedNativeMemberAuthCurrentForRead } from "@/src/lib/better-auth/native-auth";
import {
  COMPANION_DEVICE_SYNC_PROVIDER,
  validateCompanionSignInRequestBody,
} from "@/src/lib/device-sync/companion";
import { createHostedDeviceSyncPublicIngressService } from "@/src/lib/device-sync/public-ingress-service";
import { jsonOk, withJsonError } from "@/src/lib/device-sync/settings-http";
import { readOptionalJsonObject } from "@/src/lib/http";
import {
  requireHostedCompanionMemberAuthFromRequest,
} from "@/src/lib/hosted-onboarding/companion-member-access";
import { resolveHostedSignupTimeZone } from "@/src/lib/hosted-onboarding/time-zone-hint";
import { assertHostedHistoricalLaunchConsentGranted } from "@/src/lib/legal/consent";
import { getPrisma } from "@/src/lib/prisma";

// Companion sign-in token exchange accepts explicitly classified native bearer
// credentials through their own verifier, with no browser cookie authority.
// New logins enter the same hosted member,
// consent, Starter enrollment, and activation owners as Web before Junction authority is
// issued. The token is returned exactly once and must never be logged or
// persisted; do not add logging of the session result to this route.
export const POST = withJsonError(async (request: Request) => {
  // Validate the public request contract before signup can create or mutate a
  // hosted member. Installation metadata remains validated and discarded; the
  // spec's `companion_installations` record is deferred until operationally
  // needed.
  const body = await readOptionalJsonObject(request);
  const signIn = validateCompanionSignInRequestBody(body);
  const timeZone = resolveHostedSignupTimeZone({
    clientTimeZone: body.timeZone,
    headers: request.headers,
  });

  const prisma = getPrisma();
  const auth = await requireHostedCompanionMemberAuthFromRequest({
    prisma,
    request,
    ...(timeZone ? { timeZone } : {}),
  });
  const publicIngress = createHostedDeviceSyncPublicIngressService(request);
  const session = await publicIngress.createSdkSignInSession(
    auth.member.id,
    COMPANION_DEVICE_SYNC_PROVIDER,
    signIn.connectionIntent,
    signIn.sourceProviderSlug,
  );

  // Logout or consent withdrawal may have completed during the provider round trip.
  await assertHostedHistoricalLaunchConsentGranted({ memberId: auth.member.id, prisma });
  await assertHostedNativeMemberAuthCurrentForRead(auth, prisma);
  return jsonOk({
    signInToken: session.signInToken,
    environment: session.environment,
  });
});
