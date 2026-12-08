import "server-only";

import { Prisma, type PrismaClient } from "@prisma/client";
import {
  buildHostedExecutionPrefixedSafeErrorDiagnostics,
} from "@murphai/hosted-execution";
import { HOSTED_ASSISTANT_ASTRA_MODEL } from "@murphai/hosted-execution/assistant-model";
import {
  parseHostedCustomConnectionManifestEntries,
  parseHostedWorkspaceReadResponse,
} from "@murphai/hosted-execution/parsers";
import type { HostedWorkspaceReadResponse } from "@murphai/hosted-execution/runtime-control";

import {
  HOSTED_CUSTOM_CONNECTION_MANIFEST_ROW_SELECT,
  HOSTED_CUSTOM_CONNECTION_MANIFEST_WHERE,
  projectConnectionManifestRows,
} from "@/src/lib/custom-connections/catalog";
import {
  HOSTED_MEMBER_ASSISTANT_MODEL_SELECT,
  readHostedMemberAssistantModelPreference,
  type HostedMemberAssistantModelResolution,
  type HostedMemberAssistantModelState,
} from "@/src/lib/hosted-onboarding/assistant-model-preference";
import { isHostedLapsedBillingStatus } from "@/src/lib/hosted-onboarding/lifecycle";
import { hasStrictHostedPersonAccess } from "@/src/lib/hosted-onboarding/member-access";
import {
  hostedRuntimeUsageMemberSelect,
  resolveHostedRuntimeAiUsageGate,
} from "@/src/lib/hosted-orchestration/runtime-usage-decision";
import { getPrisma } from "@/src/lib/prisma";
import { readHostedWorkspace, type HostedWorkspaceRecord } from "./store";

const HOSTED_WORKSPACE_START_MEMBER_SELECT = Prisma.validator<Prisma.HostedMemberSelect>()({
  ...hostedRuntimeUsageMemberSelect,
  assistantModelPreference: true,
  assistantReasoningEffortPreference: true,
  createdAt: true,
  threadContainer: {
    select: {
      ...hostedRuntimeUsageMemberSelect.threadContainer.select,
      memberId: true,
    },
  },
});

const HOSTED_WORKSPACE_CLAIM_START_MEMBER_SELECT = Prisma.validator<Prisma.HostedMemberSelect>()({
  ...HOSTED_WORKSPACE_START_MEMBER_SELECT,
  customConnections: {
    orderBy: { slug: "asc" },
    select: HOSTED_CUSTOM_CONNECTION_MANIFEST_ROW_SELECT,
    take: 10,
    where: HOSTED_CUSTOM_CONNECTION_MANIFEST_WHERE,
  },
});

type HostedWorkspaceStartMemberState = Prisma.HostedMemberGetPayload<{
  select: typeof HOSTED_WORKSPACE_START_MEMBER_SELECT;
}> & {
  customConnections?: Prisma.HostedMemberGetPayload<{
    select: typeof HOSTED_WORKSPACE_CLAIM_START_MEMBER_SELECT;
  }>["customConnections"];
};

export interface HostedWorkspaceReadTimingHooks {
  measure<T>(
    phase: "configuration" | "usage" | "workspace",
    run: () => Promise<T> | T,
  ): Promise<T>;
}

const PASS_THROUGH_TIMING: HostedWorkspaceReadTimingHooks = {
  measure: async (_phase, run) => await run(),
};

/**
 * Shared read-only workspace start payload used by both `/api/internal/hosted-workspace`
 * and `claim` start-input bundling. Reads `hosted_member` once for both model
 * preference and read-only AI usage admission instead of running two duplicate joins.
 */
export async function readHostedWorkspaceStartPayload(input: {
  /** Only fresh committed claims may preload customConnections (matches fenced manifest POST boundary). */
  includeCustomConnections?: boolean;
  prisma?: PrismaClient;
  timing?: HostedWorkspaceReadTimingHooks;
  userId: string;
}): Promise<{
  workspace: HostedWorkspaceRecord | null;
  workspaceRead: HostedWorkspaceReadResponse;
}> {
  const prisma = input.prisma ?? getPrisma();
  const timing = input.timing ?? PASS_THROUGH_TIMING;
  const includeCustomConnections = input.includeCustomConnections === true;
  const memberRead: Promise<HostedWorkspaceStartMemberState | null> = includeCustomConnections
    ? prisma.hostedMember
        .findUnique({
          select: HOSTED_WORKSPACE_CLAIM_START_MEMBER_SELECT,
          where: { id: input.userId },
        })
        .catch(() =>
          prisma.hostedMember.findUnique({
            select: HOSTED_WORKSPACE_START_MEMBER_SELECT,
            where: { id: input.userId },
          }),
        )
    : prisma.hostedMember.findUnique({
        select: HOSTED_WORKSPACE_START_MEMBER_SELECT,
        where: { id: input.userId },
      });
  // Observe rejections independently so a configuration fallback never causes
  // an unhandled rejection if usage also observes it.
  void memberRead.catch(() => undefined);

  const [workspace, assistantConfiguration, usageGate] = await Promise.all([
    timing.measure("workspace", () =>
      readHostedWorkspace(input.prisma ? { prisma: input.prisma, userId: input.userId } : { userId: input.userId }),
    ),
    timing.measure("configuration", () => readHostedAssistantConfiguration({
      memberId: input.userId,
      memberRead,
      prisma,
    })),
    timing.measure("usage", async () => {
      const memberState = await memberRead.catch(() => undefined);
      return await resolveHostedRuntimeAiUsageGate({
        ...(memberState ? { memberState } : {}),
        mode: "read_only",
        prisma,
        userId: input.userId,
      });
    }),
  ]);
  const resolvedMemberState = await memberRead.catch(() => undefined);
  const customConnections = includeCustomConnections
    ? resolvePreloadedCustomConnections(resolvedMemberState)
    : undefined;

  const workspaceRead = parseHostedWorkspaceReadResponse({
    ...(customConnections === undefined ? {} : { customConnections }),
    fetchedAt: new Date().toISOString(),
    ...projectHostedAssistantModelAuthority(
      assistantConfiguration,
      Boolean(resolvedMemberState?.threadContainer),
    ),
    ...(assistantConfiguration?.hostedAssistantModelOverride
      ? { hostedAssistantModelOverride: assistantConfiguration.hostedAssistantModelOverride }
      : {}),
    ...(assistantConfiguration?.hostedAssistantReasoningEffortOverride
      ? { hostedAssistantReasoningEffortOverride: assistantConfiguration.hostedAssistantReasoningEffortOverride }
      : {}),
    platformAiUsageAllowed: usageGate.status === "allowed",
    workspace: workspace
      ? {
          browserVaultReplicaRef: workspace.browserVaultReplicaRef,
          checkpointedAt: workspace.checkpointedAt,
          createdAt: workspace.createdAt,
          inboxMediaRetentionWakeAt: workspace.inboxMediaRetentionWakeAt,
          nextDefaultProcessingWakeAt: workspace.nextDefaultProcessingWakeAt,
          nextDefaultProcessingWakeReason:
            workspace.nextDefaultProcessingWakeReason,
          nextWakeAt: workspace.nextWakeAt,
          nextWakeReason: workspace.nextWakeReason,
          redactedStatus: workspace.redactedStatusJson,
          snapshotRef: workspace.snapshotRef,
          systemMailboxProgressGeneration:
            workspace.systemMailboxProgressGeneration,
          updatedAt: workspace.updatedAt,
          userId: workspace.userId,
          version: workspace.version,
        }
      : null,
  });

  return { workspace, workspaceRead };
}

function resolvePreloadedCustomConnections(
  memberState: HostedWorkspaceStartMemberState | null | undefined,
): HostedWorkspaceReadResponse["customConnections"] {
  if (memberState === undefined) {
    return undefined;
  }
  if (memberState === null || Boolean(memberState.threadContainer) || memberState.suspendedAt != null) {
    return [];
  }
  if (!Array.isArray(memberState.customConnections)) {
    return undefined;
  }
  if (memberState.customConnections.length === 0) {
    return [];
  }
  // Match `connectionMemberActive`: active/sponsored/lapsed personal members are
  // resolved purely here; rare activation-proof-only members omit preload so the
  // container falls back to `/api/internal/custom-connections/manifest`.
  if (!hasStrictHostedPersonAccess(memberState) && !isHostedLapsedBillingStatus(memberState.billingStatus)) {
    return undefined;
  }
  try {
    return parseHostedCustomConnectionManifestEntries(
      projectConnectionManifestRows(memberState.customConnections),
      "Hosted workspace start payload customConnections",
    );
  } catch {
    return undefined;
  }
}

function projectHostedAssistantModelAuthority(
  configuration: HostedMemberAssistantModelResolution | null,
  isThreadContainer: boolean,
) {
  return {
    ...(configuration?.hostedAssistantPriorityUntil
      ? { hostedAssistantPriorityUntil: configuration.hostedAssistantPriorityUntil }
      : {}),
    hostedAssistantAstraAllowed: configuration?.availableModels.includes(HOSTED_ASSISTANT_ASTRA_MODEL) === true,
    // Group thread containers stay on their route's model and low reasoning
    // effort so spawned subagents inherit them instead of escalating effort.
    hostedAssistantSubagentModelOverridesAllowed:
      configuration?.solAvailable === true &&
      !isThreadContainer &&
      configuration.availableReasoningEfforts?.length !== 1,
  };
}

async function readHostedAssistantConfiguration(input: {
  memberId: string;
  memberRead: Promise<HostedMemberAssistantModelState | null>;
  prisma: PrismaClient;
}): Promise<HostedMemberAssistantModelResolution | null> {
  try {
    const memberState = await input.memberRead;
    return await readHostedMemberAssistantModelPreference({
      memberId: input.memberId,
      memberState,
      prisma: input.prisma,
    });
  } catch (error) {
    console.warn(
      "Hosted workspace assistant configuration read failed; using fleet defaults.",
      {
        ...buildHostedExecutionPrefixedSafeErrorDiagnostics({
          error,
          prefix: "preferenceRead",
        }),
        errorCode: "HOSTED_WORKSPACE_ASSISTANT_CONFIGURATION_READ_FAILED",
        fallback: "fleet_default",
        operation: "read_hosted_member_assistant_configuration",
      },
    );
    return null;
  }
}

// Compile-time check that the shared member projection satisfies model preferences.
type _AssertWorkspaceStartMemberSatisfiesModelSelect =
  Prisma.HostedMemberGetPayload<{ select: typeof HOSTED_WORKSPACE_START_MEMBER_SELECT }> extends
    HostedMemberAssistantModelState ? true : never;
const _assertWorkspaceStartMemberSatisfiesModelSelect: _AssertWorkspaceStartMemberSatisfiesModelSelect = true;
void _assertWorkspaceStartMemberSatisfiesModelSelect;
void HOSTED_MEMBER_ASSISTANT_MODEL_SELECT;
