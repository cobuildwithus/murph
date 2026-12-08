import {
  isHostedLinqConversationMessageWake,
  isHostedTelegramConversationMessageWake,
  type HostedExecutionConversationMessageWake,
  type HostedExecutionWake,
} from "@murphai/hosted-execution";
import {
  parseHostedExecutionWake,
  parseHostedRuntimeReconciliationFacts,
} from "@murphai/hosted-execution/parsers";
import {
  classifyHostedSystemMailboxExecutionClass,
  HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
  type HostedRuntimeReconciliationBlockedReason,
  type HostedRuntimeReconciliationFacts,
  type HostedRuntimeReconciliationFactsRequest,
  type HostedRuntimeReconciliationFactsWorkspace,
  type HostedRuntimeSystemMailboxFrontierClass,
} from "@murphai/hosted-execution/orchestration-control";
import {
  type HostedMailboxLaneConsumed,
  type HostedMailboxLaneLag,
} from "@murphai/hosted-execution/runtime-control";
import type { PrismaClient } from "@prisma/client";

import {
  computeHostedMailboxLaneLag,
  readHostedMailboxRedactedStatusRecord,
} from "../hosted-mailbox/lag";
import {
  readHostedMailboxConversationAiUsageHighWater,
  readHostedMailboxConversationAiUsageReplayFloor,
} from "../hosted-mailbox/ai-usage-gate";
import {
  decodeHostedMailboxStoredPayload,
  readHostedMailboxFirstLiveMemberActionAfterSeq,
  readHostedMailboxFirstLiveSystemItemAfterSeq,
  readHostedMailboxLatestPendingConversationItem,
  readHostedMailboxMaxSeqByLane,
  readHostedMailboxPayload,
  tryMarkHostedMailboxConversationAiUsageDenied,
} from "../hosted-mailbox/store";
import { readHostedMailboxProgress } from "../hosted-mailbox/projection";
import {
  sendClaimedHostedAiUsageLimitNoticeToLinqChat,
  sendClaimedHostedAiUsageLimitNoticeToTelegramThread,
} from "../hosted-execution/usage-limit-notice";
import { projectHostedAiUsageLimitNoticeForDelivery } from "../hosted-execution/usage-limit-notice-message";
import { hostedRuntimeMemberEligibleWhere, readActiveHostedMemberAccess } from "../hosted-onboarding/member-access";
import {
  readHostedWorkspace,
  type HostedWorkspaceRecord,
} from "../hosted-workspace/store";
import {
  getPrisma,
} from "../prisma";
import { readHostedHealthDataConsentState } from "../legal/consent";
import {
  resolveHostedRuntimeAiUsageGate,
  type HostedRuntimeUsageGateCheck,
} from "./runtime-usage-decision";

type HostedRuntimeReconciliationUsageGateStatus =
  | HostedRuntimeUsageGateCheck["status"]
  | "not_required";

type HostedRuntimeReconciliationUsageGateMode = "mutating" | "read_only";
type HostedRuntimeReconciliationDecisionSource = "workflow" | "status";
type HostedRuntimeDeniedAiUsageDecision =
  Extract<HostedRuntimeUsageGateCheck, { status: "denied" }>["decision"];

export type HostedRuntimeReconciliationFactsStage =
  | "canonical_access_workspace"
  | "canonical_consent"
  | "canonical_mailbox"
  | "canonical_projection"
  | "canonical_usage";

const HOSTED_RUNTIME_RECONCILIATION_FACTS_LOG_SCHEMA =
  "murph.hosted-runtime.reconciliation-facts.v1";

export async function readHostedRuntimeReconciliationFacts(
  input: HostedRuntimeReconciliationFactsRequest & {
    decisionSource?: HostedRuntimeReconciliationDecisionSource;
    now?: Date | string;
    usageGateMode?: HostedRuntimeReconciliationUsageGateMode;
  },
  reportStage?: (stage: HostedRuntimeReconciliationFactsStage) => void,
): Promise<HostedRuntimeReconciliationFacts> {
  reportStage?.("canonical_access_workspace");
  const prisma = getPrisma();
  const now = normalizeHostedRuntimeReconciliationDate(input.now);
  const [hasActiveAccess, workspace] = await Promise.all([
    readActiveHostedMemberAccess({
      forRuntimeStart: true,
      memberId: input.userId,
      prisma,
    }),
    readHostedWorkspace({ prisma, userId: input.userId }),
  ]);
  reportStage?.("canonical_projection");
  const projectedWorkspace = projectHostedRuntimeReconciliationWorkspace(workspace);

  if (!hasActiveAccess) {
    const facts = await buildHostedRuntimeInactiveFacts({
      now, prisma, userId: input.userId, workspace: projectedWorkspace,
    });
    emitHostedRuntimeReconciliationFacts({
      now,
      facts,
      request: input,
      usageGateRequired: false,
      usageGateStatus: "not_required",
    });
    return facts;
  }

  reportStage?.("canonical_consent");
  const healthDataConsentState = await readHostedHealthDataConsentState({
    memberId: input.userId,
    prisma,
  });
  reportStage?.("canonical_projection");
  if (healthDataConsentState === "revoked") {
    const facts = buildHostedRuntimeConsentWithdrawnFacts(projectedWorkspace);
    emitHostedRuntimeReconciliationFacts({
      now,
      facts,
      request: input,
      usageGateRequired: false,
      usageGateStatus: "health_data_consent_withdrawn",
    });
    return facts;
  }

  reportStage?.("canonical_mailbox");
  const { maxSeqByLane, consumedSeqByLane } = await readHostedMailboxProgress({
    now, prisma, userId: input.userId,
  });
  reportStage?.("canonical_projection");
  const redactedStatus = readHostedMailboxRedactedStatusRecord(
    workspace?.redactedStatusJson,
  );
  const mailboxLag = maxSeqByLane.map((highWater) =>
    computeHostedMailboxLaneLag({
      highWater,
      redactedStatusJson: redactedStatus,
    })
  );

  if (!projectedWorkspace) {
    const facts = buildHostedRuntimeBlockedFacts({
      mailboxLag,
      reason: "hosted_runtime_not_configured",
      retryAt: null,
      workspace: null,
    });
    emitHostedRuntimeReconciliationFacts({
      now,
      facts,
      request: input,
      usageGateRequired: false,
      usageGateStatus: "not_required",
    });
    return facts;
  }

  reportStage?.("canonical_mailbox");
  const modelFreeWakeAt = readHostedRuntimeSystemModelFreeWakeAt(workspace);
  const systemMailboxFrontierInput = {
    at: now,
    defaultProcessingWakeAt: readHostedRuntimeDefaultProcessingWake(projectedWorkspace).at,
    handledThroughSeq: projectedWorkspace.hostedMailboxSystemHandledThroughSeq ?? "0",
    mailboxLag,
    modelFreeWakeAt,
    prisma,
    userId: input.userId,
  };
  const workspaceWithSystemMailboxFrontier = {
    ...projectedWorkspace,
    systemMailboxFrontier: await readHostedRuntimeSystemMailboxFrontier(systemMailboxFrontierInput),
  } satisfies HostedRuntimeReconciliationFactsWorkspace;

  reportStage?.("canonical_projection");
  const freshConversationMailboxLag = hasHostedFreshConversationMailboxLag({
    consumedSeqByLane,
    mailboxLag,
  });

  reportStage?.("canonical_usage");
  const usageGateRequired = hostedRuntimeReconciliationNeedsAiUsageGate({
    freshConversationMailboxLag,
    now,
    workspace: workspaceWithSystemMailboxFrontier,
  });

  if (usageGateRequired) {
    const gate = await resolveHostedRuntimeAiUsageGate({
      // Reconciliation predicts runnable work; spend accounting owns period
      // creation. Confirm denials under the existing lock before acting on them.
      mode: input.usageGateMode === "read_only" ? "read_only" : "read_first",
      now,
      userId: input.userId,
    });

    if (gate.status === "health_data_consent_withdrawn") {
      reportStage?.("canonical_consent");
      // A thread container inherits its owner's denial here, but claim still
      // admits its retention and model-free work. Only its own withdrawal quiesces.
      const withdrawn = await readHostedHealthDataConsentState({
        memberId: input.userId,
        prisma,
      }) === "revoked";
      reportStage?.("canonical_projection");
      const facts = withdrawn
        ? buildHostedRuntimeConsentWithdrawnFacts(projectedWorkspace)
        : buildHostedRuntimeBlockedFacts({
            mailboxLag,
            reason: "health_data_consent_withdrawn",
            retryAt: null,
            workspace: workspaceWithSystemMailboxFrontier,
          });
      emitHostedRuntimeReconciliationFacts({
        now,
        facts,
        request: input,
        usageGateRequired: true,
        usageGateStatus: gate.status,
      });
      return facts;
    }

    if (gate.status === "denied") {
      // Only the canonical denial permits the broader deterministic selection.
      // Keep the runner's imported watermark/projection authoritative under skew.
      workspaceWithSystemMailboxFrontier.systemMailboxFrontier =
        await readHostedRuntimeSystemMailboxFrontier({
          ...systemMailboxFrontierInput,
          assistantExecutionBlocked: true,
        });
      let noticeRetryAt: Date | null = null;
      if ((input.usageGateMode ?? "mutating") === "mutating") {
        if (freshConversationMailboxLag) {
          await tryMarkHostedMailboxConversationAiUsageDenied({
            afterConversationLaneSeq: readHostedConversationFreshWorkFloor({
              consumedSeqByLane,
              mailboxLag,
            }),
            prisma,
            throughConversationLaneSeq:
              readHostedMailboxConversationAiUsageHighWater({
                lanes: mailboxLag,
              }),
            userId: input.userId,
          });
        }
        noticeRetryAt = await sendHostedRuntimeUsageDeniedNoticeForPendingConversation({
          consumedSeqByLane,
          decision: gate.decision,
          mailboxLag,
          prisma,
          userId: input.userId,
        });
      }
      reportStage?.("canonical_projection");
      const facts = buildHostedRuntimeBlockedFacts({
        mailboxLag,
        reason: "ai_usage_denied",
        retryAt: resolveHostedRuntimeAiBlockedRetryAt({
          aiRetryAt: gate.decision.retryAfter.toISOString(),
          modelFreeWakeAt,
          noticeRetryAt,
          now,
          workspace: workspaceWithSystemMailboxFrontier,
        }),
        workspace: workspaceWithSystemMailboxFrontier,
      });
      emitHostedRuntimeReconciliationFacts({
        now,
        facts,
        request: input,
        usageGateRequired: true,
        usageGateStatus: gate.status,
      });
      return facts;
    }

    reportStage?.("canonical_projection");
    const facts = parseHostedRuntimeReconciliationFacts({
      blocked: null,
      mailboxLag,
      workspace: workspaceWithSystemMailboxFrontier,
    });
    emitHostedRuntimeReconciliationFacts({
      now,
      facts,
      request: input,
      usageGateRequired: true,
      usageGateStatus: gate.status,
    });
    return facts;
  }

  reportStage?.("canonical_projection");
  const facts = parseHostedRuntimeReconciliationFacts({
    blocked: null,
    mailboxLag,
    workspace: workspaceWithSystemMailboxFrontier,
  });
  emitHostedRuntimeReconciliationFacts({
    now,
    facts,
    request: input,
    usageGateRequired: false,
    usageGateStatus: "not_required",
  });
  return facts;
}

async function buildHostedRuntimeInactiveFacts(input: {
  now: Date;
  prisma: PrismaClient;
  userId: string;
  workspace: HostedRuntimeReconciliationFactsWorkspace | null;
}): Promise<HostedRuntimeReconciliationFacts> {
  const { now, prisma, workspace } = input;
  const retentionEligible = workspace?.inboxMediaRetentionWakeAt != null
    && await prisma.hostedMember.findUnique({
      select: { id: true },
      where: { id: input.userId, runtimeDormantAt: null, AND: [hostedRuntimeMemberEligibleWhere()] },
    });
  const retentionWakeAt = retentionEligible ? workspace.inboxMediaRetentionWakeAt : null;
  return buildHostedRuntimeBlockedFacts({
    mailboxLag: [],
    reason: "user_not_active",
    retryAt: readHostedRuntimeFutureTimestamp(retentionWakeAt, now),
    workspace: workspace ? {
      ...workspace,
      systemMailboxFrontier: null,
      inboxMediaRetentionWakeAt: retentionWakeAt,
    } : null,
  });
}

function buildHostedRuntimeConsentWithdrawnFacts(
  workspace: HostedRuntimeReconciliationFactsWorkspace | null,
): HostedRuntimeReconciliationFacts {
  return buildHostedRuntimeBlockedFacts({
    mailboxLag: [],
    reason: "health_data_consent_withdrawn",
    retryAt: null,
    workspace: workspace ? {
      ...workspace,
      systemMailboxFrontier: null,
      inboxMediaRetentionWakeAt: null,
      nextWakeAt: null,
      nextWakeReason: null,
      ...(workspace.systemMailboxProgressGeneration === undefined ? {} : {
        nextDefaultProcessingWakeAt: null,
        nextDefaultProcessingWakeReason: null,
      }),
    } : null,
  });
}

function buildHostedRuntimeBlockedFacts(input: {
  mailboxLag: HostedMailboxLaneLag[];
  reason: HostedRuntimeReconciliationBlockedReason;
  retryAt: string | null;
  workspace: HostedRuntimeReconciliationFactsWorkspace | null;
}): HostedRuntimeReconciliationFacts {
  return parseHostedRuntimeReconciliationFacts({
    blocked: {
      reason: input.reason,
      retryAt: input.retryAt,
    },
    mailboxLag: input.mailboxLag,
    workspace: input.workspace,
  });
}

function hostedRuntimeReconciliationNeedsAiUsageGate(input: {
  freshConversationMailboxLag: boolean;
  now: Date;
  workspace: HostedRuntimeReconciliationFactsWorkspace;
}): boolean {
  const defaultProcessingWake = readHostedRuntimeDefaultProcessingWake(
    input.workspace,
  );
  if (
    defaultProcessingWake.reason === HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON
    && isHostedRuntimeWakeDue(defaultProcessingWake.at, input.now)
  ) {
    return false;
  }

  if (input.freshConversationMailboxLag) {
    return true;
  }

  return isHostedRuntimeWakeDue(defaultProcessingWake.at, input.now)
    && isHostedRuntimeModelCapableWorkspaceWakeReason(defaultProcessingWake.reason);
}

function resolveHostedRuntimeAiBlockedRetryAt(input: {
  aiRetryAt: string | null;
  modelFreeWakeAt: string | null | undefined;
  noticeRetryAt: Date | null;
  now: Date;
  workspace: HostedRuntimeReconciliationFactsWorkspace;
}): string | null {
  const defaultProcessingWake = readHostedRuntimeDefaultProcessingWake(
    input.workspace,
  );
  return earliestHostedRuntimeReconciliationTimestamp([
    input.noticeRetryAt?.toISOString() ?? null,
    input.aiRetryAt,
    readHostedRuntimeFutureTimestamp(input.modelFreeWakeAt ?? null, input.now),
    defaultProcessingWake.reason === HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON
      ? readHostedRuntimeFutureTimestamp(defaultProcessingWake.at, input.now)
      : null,
    readHostedRuntimeFutureTimestamp(input.workspace.inboxMediaRetentionWakeAt, input.now),
  ]);
}

async function sendHostedRuntimeUsageDeniedNoticeForPendingConversation(input: {
  consumedSeqByLane: readonly HostedMailboxLaneConsumed[];
  decision: HostedRuntimeDeniedAiUsageDecision;
  mailboxLag: readonly HostedMailboxLaneLag[];
  prisma: PrismaClient;
  userId: string;
}): Promise<Date | null> {
  const decision = input.decision;
  if (
    decision.reason !== "ai_usage_limit_exceeded"
    || !decision.userNotice
    || !hasHostedFreshConversationMailboxLag({
      consumedSeqByLane: input.consumedSeqByLane,
      mailboxLag: input.mailboxLag,
    })
  ) {
    return null;
  }

  const wake = await readHostedRuntimePendingUsageDeniedNoticeWake({
    consumedSeqByLane: input.consumedSeqByLane,
    mailboxLag: input.mailboxLag,
    prisma: input.prisma,
    userId: input.userId,
  });
  if (!wake) {
    return null;
  }

  const attemptedAt = new Date();
  if (isHostedLinqConversationMessageWake(wake)) {
    const result = await sendClaimedHostedAiUsageLimitNoticeToLinqChat({
      chatId: wake.message.linqMessage.chatId,
      claimToken: {
        periodStart: decision.periodStart.toISOString(),
        planResetAt: decision.planResetAt?.toISOString() ?? null,
        sentAt: attemptedAt.toISOString(),
        usageCreditLedgerVersion: decision.usageCreditLedgerVersion.toString(),
      },
      memberId: input.userId,
      message: await projectHostedAiUsageLimitNoticeForDelivery({
        memberId: input.userId,
        message: decision.userNotice.message,
        noticeCode: decision.userNotice.code,
        prisma: input.prisma,
      }),
      noticeCode: decision.userNotice.code,
      occurredAt: wake.occurredAt,
      prisma: input.prisma,
      replyToMessageId: wake.message.linqMessage.messageId,
      routeAuthority: wake.message.routeAuthority ?? null,
      sourceEventId: wake.eventId,
    });
    return result.status === "in_flight" ? result.retryAt : null;
  }

  if (isHostedTelegramConversationMessageWake(wake)) {
    const result = await sendClaimedHostedAiUsageLimitNoticeToTelegramThread({
      memberId: input.userId,
      message: await projectHostedAiUsageLimitNoticeForDelivery({
        memberId: input.userId,
        message: decision.userNotice.message,
        noticeCode: decision.userNotice.code,
        prisma: input.prisma,
      }),
      noticeCode: decision.userNotice.code,
      periodStart: decision.periodStart,
      planResetAt: decision.planResetAt,
      prisma: input.prisma,
      replyToMessageId: wake.message.telegramMessage.messageId,
      sentAt: attemptedAt,
      sourceEventId: wake.eventId,
      target: wake.message.telegramMessage.threadId,
      usageCreditLedgerVersion: decision.usageCreditLedgerVersion,
    });
    return result.status === "in_flight" ? result.retryAt : null;
  }

  return null;
}

async function readHostedRuntimePendingUsageDeniedNoticeWake(input: {
  consumedSeqByLane: readonly HostedMailboxLaneConsumed[];
  mailboxLag: readonly HostedMailboxLaneLag[];
  prisma: NonNullable<Parameters<typeof readHostedMailboxPayload>[0]["prisma"]>;
  userId: string;
}): Promise<
  | HostedExecutionConversationMessageWake
  | null
> {
  const afterSeq = readHostedConversationFreshWorkFloor({
    consumedSeqByLane: input.consumedSeqByLane,
    mailboxLag: input.mailboxLag,
  }).toString();

  // Usage-denial notices target only the current pending input.
  // Do not decode an unbounded conversation backlog here.
  const pendingItem = await readHostedMailboxLatestPendingConversationItem({
    afterSeq,
    prisma: input.prisma,
    userId: input.userId,
  });
  if (!pendingItem) {
    return null;
  }
  const pendingSeq = parseHostedMailboxReconciliationSeq(pendingItem.laneSeq);
  const cursorSeq = parseHostedMailboxReconciliationSeq(afterSeq);
  if (pendingSeq === null || cursorSeq === null || pendingSeq <= cursorSeq) {
    return null;
  }

  const wake = await readHostedRuntimePendingConversationWake({
    item: pendingItem,
    prisma: input.prisma,
  });
  if (wake?.kind === "conversation.message") {
    return wake;
  }
  return null;
}

async function readHostedRuntimePendingConversationWake(input: {
  item: Awaited<ReturnType<typeof readHostedMailboxLatestPendingConversationItem>>;
  prisma: NonNullable<Parameters<typeof readHostedMailboxPayload>[0]["prisma"]>;
}): Promise<HostedExecutionWake | null> {
  if (!input.item) {
    return null;
  }

  const payload = input.item.payloadRef
    ? await readHostedMailboxPayload({
        item: input.item,
        payloadRef: input.item.payloadRef,
        prisma: input.prisma,
      })
    : null;
  const decoded = await decodeHostedMailboxStoredPayload({
    dedupeKey: input.item.dedupeKey,
    kind: input.item.kind,
    lane: input.item.lane,
    laneSeq: input.item.laneSeq,
    mailboxItemId: input.item.id,
    occurredAt: input.item.occurredAt,
    payloadCiphertext: payload?.payloadCiphertext ?? null,
    payloadInlineCiphertext: input.item.payloadInlineCiphertext,
    payloadSchema: input.item.payloadSchema,
    prisma: input.prisma,
    userId: input.item.userId,
  });

  return decoded ? parseHostedExecutionWake(decoded) : null;
}

function hasHostedMailboxLag(
  mailboxLag: readonly HostedMailboxLaneLag[],
  targetLane?: HostedMailboxLaneLag["lane"],
): boolean {
  return mailboxLag.some((laneLag) => {
    if (targetLane !== undefined && laneLag.lane !== targetLane) {
      return false;
    }
    try {
      return BigInt(laneLag.lag) > 0n;
    } catch {
      return false;
    }
  });
}

function hasHostedFreshConversationMailboxLag(input: {
  consumedSeqByLane: readonly HostedMailboxLaneConsumed[];
  mailboxLag: readonly HostedMailboxLaneLag[];
}): boolean {
  const maxSeq = parseHostedMailboxReconciliationSeq(
    input.mailboxLag.find((laneLag) => laneLag.lane === "conversation")?.maxSeq,
  );
  if (maxSeq === null) {
    return false;
  }

  return maxSeq > readHostedConversationFreshWorkFloor(input);
}

function readHostedConversationFreshWorkFloor(input: {
  consumedSeqByLane: readonly HostedMailboxLaneConsumed[];
  mailboxLag: readonly HostedMailboxLaneLag[];
}): bigint {
  return readHostedMailboxConversationAiUsageReplayFloor({
    consumedSeqByLane: input.consumedSeqByLane,
    lanes: input.mailboxLag,
  });
}

function parseHostedMailboxReconciliationSeq(
  value: string | null | undefined,
): bigint | null {
  return typeof value === "string" && /^(?:0|[1-9][0-9]*)$/u.test(value)
    ? BigInt(value)
    : null;
}

function emitHostedRuntimeReconciliationFacts(event: {
  now: Date;
  facts: HostedRuntimeReconciliationFacts;
  request: Parameters<typeof readHostedRuntimeReconciliationFacts>[0];
  usageGateRequired: boolean;
  usageGateStatus: HostedRuntimeReconciliationUsageGateStatus;
}): void {
  const { blocked, mailboxLag, workspace } = event.facts;
  const workspaceWakeDue = [
    workspace?.nextWakeAt,
    workspace?.nextDefaultProcessingWakeAt,
    workspace?.inboxMediaRetentionWakeAt,
  ].some((at) => isHostedRuntimeWakeDue(at ?? null, event.now));

  console.info("Hosted runtime reconciliation facts.", {
    blockedReason: blocked?.reason ?? null,
    component: "hosted.orchestration.reconciliation",
    conversationLagPresent: hasHostedMailboxLag(mailboxLag, "conversation"),
    decisionSource: event.request.decisionSource ?? "workflow",
    mailboxLagLaneCount: mailboxLag.length,
    retryAtPresent: typeof blocked?.retryAt === "string",
    schema: HOSTED_RUNTIME_RECONCILIATION_FACTS_LOG_SCHEMA,
    status: blocked
      ? "blocked"
      : hasHostedMailboxLag(mailboxLag)
        || workspaceWakeDue
        ? "work_pending"
        : "idle",
    usageGateRequired: event.usageGateRequired,
    usageGateStatus: event.usageGateStatus,
    userIdPresent: event.request.userId.length > 0,
    workspaceInboxMediaRetentionWakeAtPresent:
      typeof workspace?.inboxMediaRetentionWakeAt === "string",
    workspaceNextWakeAtPresent:
      typeof workspace?.nextWakeAt === "string",
    workspaceNextWakeReason: describeHostedRuntimeWakeReasonForLog(
      workspace?.nextWakeReason ?? null,
    ),
    workspaceNextDefaultProcessingWakeAtPresent:
      typeof workspace?.nextDefaultProcessingWakeAt === "string",
    workspaceNextDefaultProcessingWakeReason:
      describeHostedRuntimeWakeReasonForLog(
        workspace?.nextDefaultProcessingWakeReason ?? null,
      ),
    workspaceSystemMailboxProgressGenerationPresent:
      workspace?.systemMailboxProgressGeneration !== undefined,
    workspacePresent: workspace !== null,
  });
}

const LOGGABLE_WAKE_REASONS = new Set<string | null>([
  null, "alarm", "assistant", "assistant_due", HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
  "device-sync.reconcile", "mailbox",
]);

function describeHostedRuntimeWakeReasonForLog(reason: string | null): string | null {
  return LOGGABLE_WAKE_REASONS.has(reason) ? reason : "other";
}

function isHostedRuntimeModelCapableWorkspaceWakeReason(reason: string | null): boolean {
  return reason === "assistant" || reason === "assistant_due";
}

function isHostedRuntimeWakeDue(value: string | null, now: Date): boolean {
  const timestamp = readHostedRuntimeReconciliationTimestamp(value);
  return timestamp !== null && timestamp <= now.getTime();
}

function readHostedRuntimeFutureTimestamp(value: string | null, now: Date): string | null {
  const timestamp = readHostedRuntimeReconciliationTimestamp(value);
  if (timestamp === null || timestamp <= now.getTime()) {
    return null;
  }

  return value;
}

function earliestHostedRuntimeReconciliationTimestamp(
  values: readonly (string | null)[],
): string | null {
  let selected: string | null = null;
  let selectedMs = Number.POSITIVE_INFINITY;
  for (const value of values) {
    const timestamp = readHostedRuntimeReconciliationTimestamp(value);
    if (timestamp === null || timestamp >= selectedMs) {
      continue;
    }
    selected = value;
    selectedMs = timestamp;
  }

  return selected;
}

function readHostedRuntimeReconciliationTimestamp(value: string | null): number | null {
  if (!value) {
    return null;
  }

  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : timestamp;
}

function projectHostedRuntimeReconciliationWorkspace(
  workspace: HostedWorkspaceRecord | null,
): HostedRuntimeReconciliationFactsWorkspace | null {
  if (!workspace) return null;
  const handledThroughSeq = readHostedRuntimeSystemHandledThroughSeq(workspace.redactedStatusJson);
  return {
    ...(handledThroughSeq === undefined ? {} : { hostedMailboxSystemHandledThroughSeq: handledThroughSeq }),
    inboxMediaRetentionWakeAt: workspace.inboxMediaRetentionWakeAt,
    ...(workspace.systemMailboxProgressGeneration === null ? {} : {
      nextDefaultProcessingWakeAt: workspace.nextDefaultProcessingWakeAt,
      nextDefaultProcessingWakeReason: workspace.nextDefaultProcessingWakeReason,
      systemMailboxProgressGeneration: workspace.systemMailboxProgressGeneration,
    }),
    nextWakeAt: workspace.nextWakeAt,
    nextWakeReason: workspace.nextWakeReason,
    version: workspace.version,
  };
}

function readHostedRuntimeDefaultProcessingWake(
  workspace: HostedRuntimeReconciliationFactsWorkspace,
): { at: string | null; reason: string | null } {
  return workspace.systemMailboxProgressGeneration === undefined
    ? {
        at: workspace.nextWakeAt,
        reason: workspace.nextWakeReason,
      }
    : {
        at: workspace.nextDefaultProcessingWakeAt ?? null,
        reason: workspace.nextDefaultProcessingWakeReason ?? null,
      };
}

async function readHostedRuntimeSystemMailboxFrontier(input: {
  assistantExecutionBlocked?: boolean;
  at: Date;
  defaultProcessingWakeAt: string | null;
  handledThroughSeq: string;
  mailboxLag: readonly HostedMailboxLaneLag[];
  modelFreeWakeAt: string | null | undefined;
  prisma: PrismaClient;
  userId: string;
}): Promise<HostedRuntimeSystemMailboxFrontierClass | null> {
  const systemLane = input.mailboxLag.find(({ lane }) => lane === "system");
  const systemMaxSeq = systemLane?.maxSeq ?? "0";
  const importedSeq = systemLane?.importedSeq ?? "0";
  const legacyCheckpoint = input.modelFreeWakeAt === undefined;
  const unimportedAfterSeq = !legacyCheckpoint && BigInt(importedSeq) > BigInt(input.handledThroughSeq)
    ? importedSeq
    : input.handledThroughSeq;

  // Interactive member actions take priority over background model-free wakes
  // when AI execution is allowed so Web wakes `default` directly on Run #1.
  if (!input.assistantExecutionBlocked && BigInt(systemMaxSeq) > BigInt(unimportedAfterSeq)) {
    const memberAction = await readHostedMailboxFirstLiveMemberActionAfterSeq({
      afterSeq: unimportedAfterSeq,
      at: input.at,
      prisma: input.prisma,
      userId: input.userId,
    });
    if (memberAction) {
      return "default_owned";
    }
  }

  // Local continuations can outlive the Web handled prefix entirely.
  if (isHostedRuntimeWakeDue(input.modelFreeWakeAt ?? null, input.at)) return "model_free";
  if (BigInt(systemMaxSeq) <= BigInt(input.handledThroughSeq)) {
    return null;
  }

  const frontier = await readHostedMailboxFirstLiveSystemItemAfterSeq({
    afterSeq: input.handledThroughSeq,
    at: input.at,
    prisma: input.prisma,
    userId: input.userId,
  });
  if (!frontier) {
    return null;
  }

  const executionClass = classifyHostedFirstLiveSystemItemOwnership({ ...frontier, assistantExecutionBlocked: input.assistantExecutionBlocked });
  if (legacyCheckpoint && executionClass === "model_free") return executionClass;
  // Only the runtime knows whether an imported independent row is still pending.
  // Old checkpoints retain the exact handled-prefix lookup until they publish it.
  const independent = await readHostedMailboxFirstLiveSystemItemAfterSeq({
    afterSeq: unimportedAfterSeq,
    at: input.at,
    modelFreeOnly: true,
    assistantExecutionBlocked: input.assistantExecutionBlocked,
    prisma: input.prisma,
    userId: input.userId,
  });
  if (independent) {
    return classifyHostedFirstLiveSystemItemOwnership({ ...independent, assistantExecutionBlocked: input.assistantExecutionBlocked });
  }
  if (executionClass !== "default_owned") return null;
  if (!isHostedDefaultHeadWaitingOnRuntimeRetry({ ...input, headSeq: frontier.laneSeq, importedSeq, legacyCheckpoint })) {
    return executionClass;
  }
  // Only a later, unimported row can still be default work now.
  const unimported = await readHostedMailboxFirstLiveSystemItemAfterSeq({
    afterSeq: importedSeq,
    at: input.at,
    prisma: input.prisma,
    userId: input.userId,
  });
  return unimported ? classifyHostedFirstLiveSystemItemOwnership(unimported) : null;
}

// An imported default head with a future runtime default wake is waiting on
// the runtime's own retry. Temporal admits default_owned immediately, so
// reporting it would rerun an idle container every few seconds until that wake.
function isHostedDefaultHeadWaitingOnRuntimeRetry(input: {
  assistantExecutionBlocked?: boolean;
  at: Date;
  defaultProcessingWakeAt: string | null;
  headSeq: string;
  importedSeq: string;
  legacyCheckpoint: boolean;
}): boolean {
  return !input.legacyCheckpoint
    && !input.assistantExecutionBlocked
    && BigInt(input.headSeq) <= BigInt(input.importedSeq)
    && readHostedRuntimeFutureTimestamp(input.defaultProcessingWakeAt, input.at) !== null;
}

function readHostedRuntimeSystemModelFreeWakeAt(
  workspace: HostedWorkspaceRecord | null,
): string | null | undefined {
  const status = readHostedMailboxRedactedStatusRecord(workspace?.redactedStatusJson);
  if (status?.hostedMailboxSystemModelFreeWakeVersion !== workspace?.version) return undefined;
  const at = status?.hostedMailboxSystemModelFreeWakeAt;
  return at === null || typeof at === "string" && Number.isFinite(Date.parse(at))
    ? at
    : undefined;
}

export function classifyHostedFirstLiveSystemItemOwnership(input: {
  assistantExecutionBlocked?: boolean;
  dedupeKey: string | null | undefined;
  kind: string;
}): HostedRuntimeSystemMailboxFrontierClass {
  return classifyHostedSystemMailboxExecutionClass(input);
}

function readHostedRuntimeSystemHandledThroughSeq(
  redactedStatusJson: HostedWorkspaceRecord["redactedStatusJson"],
): string | undefined {
  const value = readHostedMailboxRedactedStatusRecord(redactedStatusJson)?.[
    "hostedMailboxSystemHandledThroughSeq"
  ];
  return typeof value === "string" && /^[0-9]+$/u.test(value)
    ? value
    : undefined;
}

function normalizeHostedRuntimeReconciliationDate(
  value: Date | string | undefined,
): Date {
  if (value instanceof Date) {
    return value;
  }

  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }

  return new Date();
}
