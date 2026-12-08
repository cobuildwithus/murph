import "server-only";

import type { HostedMember } from "@prisma/client";
import {
  listConfiguredDeviceSyncConnectTargets,
  readConfiguredDeviceSyncConnectTargetConfigs,
} from "@murphai/device-syncd/connect-config";

import {
  type HostedDeviceSyncSettingsConnectTarget,
  type HostedDeviceSyncSettingsResponse,
} from "./settings-surface";
import { readHostedDeviceSyncEnvironment } from "./env";
import { resolveConfiguredHostedDeviceSyncPublicBaseUrl } from "./public-base-url";
import { buildHostedDeviceSyncSettingsSurfaceResponse } from "./sidebar-status-service";
import {
  assertActiveHostedMemberAccessAllowed,
} from "../hosted-onboarding/member-access";
import type { HostedOnboardingReadClient } from "../hosted-onboarding/shared";

export async function buildHostedDeviceSyncSettingsResponse(input: {
  member: Pick<HostedMember, "billingStatus" | "id" | "suspendedAt">;
  prisma?: HostedOnboardingReadClient;
  publicBaseUrl?: string | null;
  // Only for finding what a member may disconnect: reducing authority stays
  // possible without product access. Every read of sources keeps the check.
  toDisconnect?: true;
  catalog?: true;
}): Promise<HostedDeviceSyncSettingsResponse> {
  if (!input.toDisconnect) {
    await assertActiveHostedMemberAccessAllowed({
      memberId: input.member.id,
      prisma: input.prisma,
    });
  }
  const env = readHostedDeviceSyncEnvironment(process.env);

  return buildHostedDeviceSyncSettingsSurfaceResponse({
    connectTargets: listConfiguredDeviceSyncConnectTargets(
      readConfiguredDeviceSyncConnectTargetConfigs(process.env),
    ).map((target): HostedDeviceSyncSettingsConnectTarget => ({
      connectSourceId: target.connectSourceId,
      connectTarget: target.connectTarget,
      provider: target.provider,
      sourceProviderSlug: target.sourceProviderSlug ?? null,
    })),
    ...(input.catalog && { catalog: true }),
    memberId: input.member.id,
    publicBaseUrl:
      input.publicBaseUrl ?? resolveConfiguredHostedDeviceSyncPublicBaseUrl(env),
  });
}
