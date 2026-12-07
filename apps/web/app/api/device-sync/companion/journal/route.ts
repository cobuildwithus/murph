import { isCloudflareHostedControlBrowserVaultReplicaNotFoundError } from "@murphai/cloudflare-hosted-control/client";
import { assessBrowserVaultReplicaFreshness } from "@murphai/hosted-execution";
import { parseHostedBrowserVaultReplicaRef } from "@murphai/hosted-execution/parsers";
import { generateHostedUserRecipientMlKem768KeyPair } from "@murphai/runtime-state";

import { assertHostedNativeMemberAuthCurrentForRead } from "@/src/lib/better-auth/native-auth";
import { assertBrowserVaultMemberAuthority } from "@/src/lib/browser-vault/authority";
import { decodeReadyBrowserVaultSession, parseBrowserVaultSessionResponse } from "@/src/lib/browser-vault/loader";
import { readHostedExecutionControlClientIfConfigured } from "@/src/lib/hosted-execution/control";
import { requireHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { readHostedBrowserVaultReplicaState } from "@/src/lib/hosted-workspace/store";
import { getPrisma } from "@/src/lib/prisma";

// Read the saved Journal projection from the core shard. No runtime wake, calculation,
// persistence, or other vault data in the native response.
export const GET = withJsonError(async (request: Request) => {
  const prisma = getPrisma();
  const auth = await requireHostedMemberAuthFromBearerToken(request, prisma);
  await assertBrowserVaultMemberAuthority({ memberId: auth.member.id, prisma });
  const workspace = await readHostedBrowserVaultReplicaState({ userId: auth.member.id });
  const replicaRef = parseHostedBrowserVaultReplicaRef(
    workspace?.browserVaultReplicaRef ?? null,
    "Companion Journal replica ref",
  );
  if (!replicaRef) return jsonOk({ journal: null, freshness: "stale" });
  const control = readHostedExecutionControlClientIfConfigured();
  if (!control) {
    throw hostedOnboardingError({ code: "HOSTED_EXECUTION_CONTROL_NOT_CONFIGURED", message: "Journal is temporarily unavailable.", httpStatus: 503 });
  }
  const keys = await generateHostedUserRecipientMlKem768KeyPair();
  try {
    const session = parseBrowserVaultSessionResponse({
      ...await control.createBrowserVaultSession({
        browserPublicKeyJwk: keys.publicKeyJwk,
        replicaRef,
        requestedShards: ["core"],
        userId: auth.member.id,
      }),
      freshness: assessBrowserVaultReplicaFreshness({ now: new Date().toISOString(), replicaRef }).freshness,
      refreshPending: false,
      deviceSyncImportPending: false,
      workspaceVersion: workspace?.version ?? null,
    });
    if (session.state !== "ready") return jsonOk({ journal: null, freshness: "stale" });
    const loaded = await decodeReadyBrowserVaultSession({
      session,
      privateKeyJwk: keys.privateKeyJwk,
      expectedMemberId: auth.member.id,
      signal: request.signal,
    });
    // Recheck live access after the external read and before disclosing health data.
    await assertHostedNativeMemberAuthCurrentForRead(auth, prisma);
    await assertBrowserVaultMemberAuthority({ memberId: auth.member.id, prisma });
    return jsonOk({ journal: loaded.client.replica.journal ?? null, freshness: session.freshness });
  } catch (error) {
    if (isCloudflareHostedControlBrowserVaultReplicaNotFoundError(error)) {
      return jsonOk({ journal: null, freshness: "stale" });
    }
    throw error;
  }
});
