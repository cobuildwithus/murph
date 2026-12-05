import {
  parseHostedRuntimeReconciliationFacts,
} from "@murphai/hosted-execution/parsers";
import {
  HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
} from "@murphai/hosted-execution/orchestration-control";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const FIXED_NOW = "2026-05-20T12:00:00.000Z";
const MEMBER_ID = "member_orch_1";
const UNSAFE_SENTINEL = "UNSAFE_STATUS_SENTINEL";

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  decodeHostedMailboxStoredPayload: vi.fn(),
  getPrisma: vi.fn(),
  hasHostedMailboxAutomationEngagementSince: vi.fn(),
  hasHostedLinqInboundWithinDays: vi.fn(),
  hasHostedMemberEstablishedLinqHomeRoute: vi.fn(),
  hostedThreadContainerParticipantFindFirst: vi.fn(),
  hostedConsentGrantFindUnique: vi.fn(),
  hostedMemberFindUnique: vi.fn(),
  projectHostedAiUsageLimitNoticeForDelivery: vi.fn(),
  readHostedMailboxConsumedSeqByLane: vi.fn(),
  readHostedMailboxFirstLiveMemberActionAfterSeq: vi.fn(),
  readHostedMailboxFirstLiveSystemItemAfterSeq: vi.fn(),
  readHostedMailboxLatestPendingConversationItem: vi.fn(),
  readHostedMailboxMaxSeqByLane: vi.fn(),
  readHostedMailboxPayload: vi.fn(),
  readHostedMailboxProgress: vi.fn(),
  readHostedMailboxWakeByItemId: vi.fn(),
  readHostedMemberCoreState: vi.fn(),
  readHostedWorkspace: vi.fn(),
  requireHostedCloudflareCallbackRequest: vi.fn(),
  resolveHostedRuntimeAiUsageGate: vi.fn(),
  sendClaimedHostedAiUsageLimitNoticeToLinqChat: vi.fn(),
  sendClaimedHostedAiUsageLimitNoticeToTelegramThread: vi.fn(),
  tryMarkHostedMailboxConversationAiUsageDenied: vi.fn(),
}));

// Row fixtures retain their state-based access decisions; the PostgreSQL
// proof exercises the database-filtered boolean gate.
vi.mock("@/src/lib/hosted-onboarding/member-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/hosted-onboarding/member-access")>();
  return {
    ...actual,
    readActiveHostedMemberAccess: async (
      input: Parameters<typeof actual.readActiveHostedMemberAccess>[0],
    ) => await actual.readActiveHostedMemberAccessState(input) !== null,
  };
});

vi.mock("next/server", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/server")>(),
  after: mocks.after,
}));

vi.mock("@/src/lib/hosted-execution/cloudflare-callback-auth", () => ({
  requireHostedCloudflareCallbackRequest: mocks.requireHostedCloudflareCallbackRequest,
}));

vi.mock("@/src/lib/hosted-mailbox/projection", () => ({
  readHostedMailboxProgress: mocks.readHostedMailboxProgress,
}));

vi.mock("@/src/lib/hosted-mailbox/store", () => ({
  decodeHostedMailboxStoredPayload: mocks.decodeHostedMailboxStoredPayload,
  hasHostedMailboxAutomationEngagementSince:
    mocks.hasHostedMailboxAutomationEngagementSince,
  readHostedMailboxConsumedSeqByLane: mocks.readHostedMailboxConsumedSeqByLane,
  readHostedMailboxFirstLiveMemberActionAfterSeq:
    mocks.readHostedMailboxFirstLiveMemberActionAfterSeq,
  readHostedMailboxFirstLiveSystemItemAfterSeq:
    mocks.readHostedMailboxFirstLiveSystemItemAfterSeq,
  readHostedMailboxLatestPendingConversationItem:
    mocks.readHostedMailboxLatestPendingConversationItem,
  readHostedMailboxMaxSeqByLane: mocks.readHostedMailboxMaxSeqByLane,
  readHostedMailboxPayload: mocks.readHostedMailboxPayload,
  readHostedMailboxWakeByItemId: mocks.readHostedMailboxWakeByItemId,
  tryMarkHostedMailboxConversationAiUsageDenied:
    mocks.tryMarkHostedMailboxConversationAiUsageDenied,
}));

vi.mock("@/src/lib/hosted-execution/usage-limit-notice", () => ({
  sendClaimedHostedAiUsageLimitNoticeToLinqChat:
    mocks.sendClaimedHostedAiUsageLimitNoticeToLinqChat,
  sendClaimedHostedAiUsageLimitNoticeToTelegramThread:
    mocks.sendClaimedHostedAiUsageLimitNoticeToTelegramThread,
}));

vi.mock("@/src/lib/hosted-execution/usage-limit-notice-message", () => ({
  projectHostedAiUsageLimitNoticeForDelivery:
    mocks.projectHostedAiUsageLimitNoticeForDelivery,
}));

vi.mock("@/src/lib/hosted-onboarding/hosted-member-store", () => ({
  readHostedMemberCoreState: mocks.readHostedMemberCoreState,
}));

vi.mock("@/src/lib/hosted-onboarding/hosted-member-routing-store", async (importOriginal) => {
  const original = await importOriginal<
    typeof import("@/src/lib/hosted-onboarding/hosted-member-routing-store")
  >();

  return {
    ...original,
    hasHostedMemberEstablishedLinqHomeRoute:
      mocks.hasHostedMemberEstablishedLinqHomeRoute,
  };
});

vi.mock("@/src/lib/hosted-onboarding/linq-daily-state", async (importOriginal) => {
  const original = await importOriginal<
    typeof import("@/src/lib/hosted-onboarding/linq-daily-state")
  >();

  return {
    ...original,
    hasHostedLinqInboundWithinDays: mocks.hasHostedLinqInboundWithinDays,
  };
});


vi.mock("@/src/lib/hosted-workspace/store", () => ({
  readHostedWorkspace: mocks.readHostedWorkspace,
}));

vi.mock("@/src/lib/prisma", () => ({
  getPrisma: mocks.getPrisma,
}));

vi.mock("@/src/lib/hosted-orchestration/runtime-usage-decision", () => ({
  resolveHostedRuntimeAiUsageGate: mocks.resolveHostedRuntimeAiUsageGate,
}));



type ReconciliationRoute = typeof import(
  "../app/api/internal/hosted-orchestration/users/[userId]/reconciliation-facts/route"
);

let reconciliationRoute: ReconciliationRoute;
let consoleInfoSpy: ReturnType<typeof vi.spyOn>;

describe("hosted orchestration reconciliation facts", () => {
  beforeAll(async () => {
    reconciliationRoute = await import(
      "../app/api/internal/hosted-orchestration/users/[userId]/reconciliation-facts/route"
    );
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    vi.clearAllMocks();
    consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.getPrisma.mockReturnValue(createPrismaClientStub());
    mocks.requireHostedCloudflareCallbackRequest.mockResolvedValue(MEMBER_ID);
    mocks.readHostedMemberCoreState.mockResolvedValue(buildActiveMemberRecord());
    mocks.hostedMemberFindUnique.mockResolvedValue(buildMemberAccessRecord());
    mocks.hostedConsentGrantFindUnique.mockResolvedValue(null);
    mocks.hasHostedMemberEstablishedLinqHomeRoute.mockResolvedValue(false);
    mocks.hasHostedMailboxAutomationEngagementSince.mockResolvedValue(false);
    mocks.hasHostedLinqInboundWithinDays.mockImplementation(async () => {
      throw new Error("Configure Linq inbound evidence explicitly for engagement tests.");
    });
    mocks.hostedThreadContainerParticipantFindFirst.mockResolvedValue(null);
    mocks.projectHostedAiUsageLimitNoticeForDelivery.mockImplementation(
      async (input: { message: string }) => input.message,
    );
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord());
    mocks.readHostedMailboxProgress.mockImplementation(async () => ({
      maxSeqByLane: await mocks.readHostedMailboxMaxSeqByLane(),
      consumedSeqByLane: await mocks.readHostedMailboxConsumedSeqByLane(),
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue(noMailboxBacklog());
    mocks.readHostedMailboxConsumedSeqByLane.mockResolvedValue([
      {
        consumedSeq: "0",
        lane: "conversation",
      },
    ]);
    mocks.readHostedMailboxFirstLiveMemberActionAfterSeq.mockResolvedValue(null);
    mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockResolvedValue(null);
    mocks.readHostedMailboxLatestPendingConversationItem.mockResolvedValue(null);
    mocks.readHostedMailboxPayload.mockResolvedValue(null);
    mocks.readHostedMailboxWakeByItemId.mockResolvedValue(null);
    mocks.decodeHostedMailboxStoredPayload.mockResolvedValue(null);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ status: "allowed" });
    mocks.tryMarkHostedMailboxConversationAiUsageDenied.mockResolvedValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("returns source-less reconciliation facts for mailbox lag", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "2",
        hostedMailboxSystemHandledThroughSeq: "11",
        payload: UNSAFE_SENTINEL,
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      {
        lane: "conversation",
        maxSeq: "5",
      },
      {
        lane: "system",
        maxSeq: "0",
      },
    ]);

    const response = await reconciliationRoute.GET(
      requestForFacts(),
      routeContext(),
    );
    const body = await response.json();
    const facts = parseHostedRuntimeReconciliationFacts(body);

    expect(response.status).toBe(200);
    expect(facts).toMatchObject({
      blocked: null,
      workspace: {
        hostedMailboxSystemHandledThroughSeq: "11",
        inboxMediaRetentionWakeAt: null,
        nextWakeAt: null,
        nextWakeReason: null,
        systemMailboxFrontier: null,
        version: "4",
      },
    });
    expect(facts.mailboxLag).toEqual([
      {
        importedSeq: "2",
        lag: "3",
        lane: "conversation",
        maxSeq: "5",
      },
      {
        importedSeq: "0",
        lag: "0",
        lane: "system",
        maxSeq: "0",
      },
    ]);
    expect(mocks.resolveHostedRuntimeAiUsageGate).toHaveBeenCalledWith({
      mode: "read_first",
      now: new Date(FIXED_NOW),
      userId: MEMBER_ID,
    });
    expect(mocks.readHostedMailboxProgress).toHaveBeenCalledExactlyOnceWith({
      now: new Date(FIXED_NOW), prisma: expect.any(Object), userId: MEMBER_ID,
    });
    expect(JSON.stringify(body)).not.toContain("redactedStatus");
    expect(JSON.stringify(body)).not.toContain(UNSAFE_SENTINEL);
    expect(JSON.stringify(body)).not.toMatch(/payload|message|transcript|source/u);
    expect(facts.workspace).not.toHaveProperty("nextDefaultProcessingWakeAt");
    expect(facts.workspace).not.toHaveProperty("nextDefaultProcessingWakeReason");
    expect(facts.workspace).not.toHaveProperty("systemMailboxProgressGeneration");
  });

  it("returns the capable system progress projection as one reconciliation facts group", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextDefaultProcessingWakeAt: "2026-05-20T12:05:00.000Z",
      nextDefaultProcessingWakeReason: "assistant_due",
      nextWakeAt: "2026-05-20T11:59:00.000Z",
      nextWakeReason: "device-sync.reconcile",
      systemMailboxProgressGeneration: "7",
    }));

    const { response, facts } = await readReconciliationFacts();

    expect(response.status).toBe(200);
    expect(facts.workspace).toMatchObject({
      nextDefaultProcessingWakeAt: "2026-05-20T12:05:00.000Z",
      nextDefaultProcessingWakeReason: "assistant_due",
      nextWakeAt: "2026-05-20T11:59:00.000Z",
      nextWakeReason: "device-sync.reconcile",
      systemMailboxProgressGeneration: "7",
    });
    expect(mocks.resolveHostedRuntimeAiUsageGate).not.toHaveBeenCalled();
  });

  it.each([
    ["nextWakeAt"],
    ["nextDefaultProcessingWakeAt"],
    ["inboxMediaRetentionWakeAt"],
  ] as const)("logs due %s as work pending without mailbox lag", async (field) => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      [field]: FIXED_NOW,
      systemMailboxProgressGeneration: "1",
    }));

    const response = await reconciliationRoute.GET(requestForFacts(), routeContext());

    expect(response.status).toBe(200);
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      "Hosted runtime reconciliation facts.",
      expect.objectContaining({ conversationLagPresent: false, status: "work_pending" }),
    );
  });

  it("logs future workspace wakes as idle", async () => {
    const future = "2026-05-20T12:01:00.000Z";
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      inboxMediaRetentionWakeAt: future,
      nextDefaultProcessingWakeAt: future,
      nextWakeAt: future,
      systemMailboxProgressGeneration: "1",
    }));

    const response = await reconciliationRoute.GET(requestForFacts(), routeContext());

    expect(response.status).toBe(200);
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      "Hosted runtime reconciliation facts.",
      expect.objectContaining({ status: "idle" }),
    );
  });

  it("keeps blocked status when a workspace wake is due", async () => {
    mocks.readHostedMemberCoreState.mockResolvedValue(null);
    mocks.hostedMemberFindUnique.mockResolvedValue(null);
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextWakeAt: FIXED_NOW,
    }));

    const response = await reconciliationRoute.GET(requestForFacts(), routeContext());

    expect(response.status).toBe(200);
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      "Hosted runtime reconciliation facts.",
      expect.objectContaining({ status: "blocked" }),
    );
  });

  it("logs one metadata-only reconciliation record", async () => {
    const response = await reconciliationRoute.GET(
      requestForFacts(),
      routeContext(),
    );

    expect(response.status).toBe(200);
    expect(consoleInfoSpy.mock.calls.filter(
      ([message]: readonly unknown[]) => message === "Hosted runtime reconciliation facts.",
    )).toHaveLength(1);
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      "Hosted runtime reconciliation facts.",
      {
        blockedReason: null,
        component: "hosted.orchestration.reconciliation",
        conversationLagPresent: false,
        decisionSource: "workflow",
        mailboxLagLaneCount: 2,
        retryAtPresent: false,
        schema: "murph.hosted-runtime.reconciliation-facts.v1",
        status: "idle",
        usageGateRequired: false,
        usageGateStatus: "not_required",
        userIdPresent: true,
        workspaceInboxMediaRetentionWakeAtPresent: false,
        workspaceNextDefaultProcessingWakeAtPresent: false,
        workspaceNextDefaultProcessingWakeReason: null,
        workspaceNextWakeAtPresent: false,
        workspaceNextWakeReason: null,
        workspacePresent: true,
        workspaceSystemMailboxProgressGenerationPresent: false,
      },
    );
    const loggedMetadata = consoleInfoSpy.mock.calls[0]?.[1];
    expect(JSON.stringify(loggedMetadata)).not.toMatch(
      /payload|body|prompt|message|transcript|redactedStatus/u,
    );
    expect(JSON.stringify(loggedMetadata)).not.toContain(MEMBER_ID);
  });

  it.each([
    {
      arrange: (failure: Error) => {
        mocks.readHostedWorkspace.mockRejectedValueOnce(failure);
      },
      stage: "canonical_access_workspace",
    },
    {
      arrange: (failure: Error) => {
        mocks.hostedConsentGrantFindUnique.mockRejectedValueOnce(failure);
      },
      stage: "canonical_consent",
    },
    {
      arrange: (failure: Error) => {
        mocks.readHostedMailboxMaxSeqByLane.mockRejectedValueOnce(failure);
      },
      stage: "canonical_mailbox",
    },
    {
      arrange: (failure: Error) => {
        const workspace = buildWorkspaceRecord();
        Object.defineProperty(workspace, "nextWakeAt", {
          get() { throw failure; },
        });
        mocks.readHostedWorkspace.mockResolvedValueOnce(workspace);
      },
      stage: "canonical_projection",
    },
    {
      arrange: (failure: Error) => {
        mocks.readHostedWorkspace.mockResolvedValueOnce(buildWorkspaceRecord({
          nextWakeAt: "2026-05-20T11:59:59.000Z",
          nextWakeReason: "assistant_due",
        }));
        mocks.resolveHostedRuntimeAiUsageGate.mockRejectedValueOnce(failure);
      },
      stage: "canonical_usage",
    },
  ] as const)(
    "logs a fixed failure record for $stage",
    async ({ arrange, stage }) => {
      const failure = new Error("synthetic canonical reconciliation failure");
      const consoleErrorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      arrange(failure);

      const response = await reconciliationRoute.GET(
        requestForFacts(),
        routeContext(),
      );

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        error: {
          code: "INTERNAL_ERROR",
          message: "Internal error.",
        },
      });
      expect(
        consoleErrorSpy.mock.calls.filter(
          ([message]) =>
            message === "Hosted runtime reconciliation facts failed.",
        ),
      ).toEqual([
        [
          "Hosted runtime reconciliation facts failed.",
          {
            errorClass: "error",
            schema: "murph.hosted-runtime.reconciliation-facts.failure.v1",
            stage,
          },
        ],
      ]);
    },
  );

  it.each([
    {
      scenario: "without a retention wake",
      retentionWakeAt: null,
      decision: buildUsageLimitExceededGateDecision(),
    },
    {
      scenario: "ahead of due retention",
      retentionWakeAt: FIXED_NOW,
      decision: buildHostedAccessInactiveUsageGateDecision(),
    },
  ])("imports pending system work before model gates: $scenario", async ({ retentionWakeAt, decision }) => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      inboxMediaRetentionWakeAt: retentionWakeAt,
      redactedStatusJson: {
        conversationImportedSeq: "0",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: "0" },
      { lane: "system", maxSeq: "1" },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ decision, status: "denied" });

    const { response, facts } = await readReconciliationFacts();

    expect(response.status).toBe(200);
    expect(facts.blocked).toBeNull();
    expect(facts.workspace?.inboxMediaRetentionWakeAt).toBe(retentionWakeAt);
    expect(mocks.resolveHostedRuntimeAiUsageGate).not.toHaveBeenCalled();
    expect(mocks.readHostedMailboxLatestPendingConversationItem).not.toHaveBeenCalled();
  });

  it("blocks non-model runtime work after explicit health-data withdrawal", async () => {
    mocks.hostedConsentGrantFindUnique.mockResolvedValue({
      scope: "launch.health-data",
      status: "revoked",
    });
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      inboxMediaRetentionWakeAt: FIXED_NOW,
      nextDefaultProcessingWakeAt: FIXED_NOW,
      nextDefaultProcessingWakeReason: "assistant",
      systemMailboxProgressGeneration: "2",
      nextWakeAt: FIXED_NOW,
      nextWakeReason: "device-sync.reconcile",
    }));

    const { facts } = await readReconciliationFacts();

    expect(facts.blocked).toEqual({
      reason: "health_data_consent_withdrawn",
      retryAt: null,
    });
    expect(facts.mailboxLag).toEqual([]);
    expect(Object.hasOwn(facts.workspace!, "systemMailboxFrontier")).toBe(true);
    expect(facts.workspace).toMatchObject({
      systemMailboxFrontier: null, inboxMediaRetentionWakeAt: null,
      nextWakeAt: null, nextWakeReason: null,
      nextDefaultProcessingWakeAt: null, nextDefaultProcessingWakeReason: null,
      systemMailboxProgressGeneration: "2",
    });
    expect(mocks.readHostedMailboxMaxSeqByLane).not.toHaveBeenCalled();
    expect(mocks.resolveHostedRuntimeAiUsageGate).not.toHaveBeenCalled();
  });

  it("does not AI-gate a due inbox media retention wake", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      inboxMediaRetentionWakeAt: FIXED_NOW,
      nextWakeAt: null,
      nextWakeReason: null,
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      {
        lane: "conversation",
        maxSeq: "2",
      },
      {
        lane: "system",
        maxSeq: "0",
      },
    ]);

    const { response, facts } = await readReconciliationFacts();

    expect(response.status).toBe(200);
    expect(facts.blocked).toBeNull();
    expect(facts.workspace).toMatchObject({
      inboxMediaRetentionWakeAt: FIXED_NOW,
      nextWakeAt: null,
      nextWakeReason: null,
    });
    expect(facts.mailboxLag).toEqual([
      {
        importedSeq: "2",
        lag: "0",
        lane: "conversation",
        maxSeq: "2",
      },
      {
        importedSeq: "0",
        lag: "0",
        lane: "system",
        maxSeq: "0",
      },
    ]);
    expect(mocks.resolveHostedRuntimeAiUsageGate).not.toHaveBeenCalled();
    expect(mocks.readHostedMailboxLatestPendingConversationItem).not.toHaveBeenCalled();
  });

  it.each([null, FIXED_NOW, "2026-05-20T12:14:00.000Z"])("preserves inactive workspace retention clocks for retention-only workflow dispatch (%s)", async (retentionWakeAt) => {
    mocks.readHostedMemberCoreState.mockResolvedValue(buildActiveMemberRecord({
      billingStatus: "not_started",
    }));
    mocks.hostedMemberFindUnique.mockResolvedValue(buildMemberAccessRecord({
      billingStatus: "not_started",
    }));
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      inboxMediaRetentionWakeAt: retentionWakeAt,
    }));

    const { response, facts } = await readReconciliationFacts();

    expect(response.status).toBe(200);
    expect(facts.mailboxLag).toEqual([]);
    expect(facts.blocked).toEqual({
      reason: "user_not_active",
      retryAt: retentionWakeAt !== null && retentionWakeAt > FIXED_NOW ? retentionWakeAt : null,
    });
    expect(facts.workspace).toMatchObject({
      inboxMediaRetentionWakeAt: retentionWakeAt,
      systemMailboxFrontier: null,
      version: "4",
    });
    expect(mocks.readHostedMailboxMaxSeqByLane).not.toHaveBeenCalled();
    expect(mocks.resolveHostedRuntimeAiUsageGate).not.toHaveBeenCalled();
  });

  it("admits fresh conversation work without usage-accounting availability", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      inboxMediaRetentionWakeAt: FIXED_NOW,
      nextWakeAt: FIXED_NOW,
      nextWakeReason: "assistant_due",
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      {
        lane: "conversation",
        maxSeq: "3",
      },
      {
        lane: "system",
        maxSeq: "0",
      },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ status: "allowed" });

    const { response, facts } = await readReconciliationFacts();

    expect(response.status).toBe(200);
    expect(facts.blocked).toBeNull();
    expect(mocks.resolveHostedRuntimeAiUsageGate).toHaveBeenCalledWith({
      mode: "read_first",
      now: new Date(FIXED_NOW),
      userId: MEMBER_ID,
    });
    expect(mocks.readHostedMailboxFirstLiveSystemItemAfterSeq).not.toHaveBeenCalled();
  });

  it.each([
    ["device-sync.wake", "device-sync.wake:item", "model_free"],
    [
      "health.daily-metric.reported",
      "health.daily-metric.reported:item",
      "model_free",
    ],
    [
      "assistant.notification.requested",
      "assistant.notification.requested:group-join:membership",
      "model_free",
    ],
    [
      "assistant.notification.requested",
      "assistant.notification.requested:generic",
      "default_owned",
    ],
    ["assistant.ask.completed", "assistant.ask.completed:item", "default_owned"],
  ] as const)(
    "classifies the first live system mailbox item %s with dedupe %s as %s",
    async (kind, dedupeKey, expectedFrontier) => {
      mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
        redactedStatusJson: {
          conversationImportedSeq: "0",
          hostedMailboxSystemHandledThroughSeq: "4",
          systemImportedSeq: "4",
        },
      }));
      mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
        { lane: "conversation", maxSeq: "0" },
        { lane: "system", maxSeq: "7" },
      ]);
      mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockResolvedValue({
        dedupeKey,
        kind,
        laneSeq: "5",
      });

      const { response, facts } = await readReconciliationFacts();

      expect(response.status).toBe(200);
      expect(facts.workspace?.systemMailboxFrontier).toBe(expectedFrontier);
      expect(mocks.readHostedMailboxFirstLiveSystemItemAfterSeq).toHaveBeenCalledWith({
        afterSeq: "4",
        at: new Date(FIXED_NOW),
        prisma: expect.objectContaining({ kind: "prisma" }),
        userId: MEMBER_ID,
      });
    },
  );

  it("exposes independent model-free work behind an assistant item without advancing handled progress", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "0", hostedMailboxSystemHandledThroughSeq: "4", systemImportedSeq: "4",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: "0" }, { lane: "system", maxSeq: "6" },
    ]);
    mocks.readHostedMailboxFirstLiveSystemItemAfterSeq
      .mockResolvedValueOnce({ dedupeKey: "assistant.ask.completed:synthetic", kind: "assistant.ask.completed", laneSeq: "5" })
      .mockResolvedValueOnce({ dedupeKey: "device-sync.wake:synthetic", kind: "device-sync.wake", laneSeq: "6" });
    const { facts } = await readReconciliationFacts();
    expect(facts.workspace?.systemMailboxFrontier).toBe("model_free");
    expect(facts.workspace?.hostedMailboxSystemHandledThroughSeq).toBe("4");
    expect(mocks.readHostedMailboxFirstLiveSystemItemAfterSeq).toHaveBeenLastCalledWith({
      afterSeq: "4", at: new Date(FIXED_NOW), modelFreeOnly: true,
      prisma: expect.objectContaining({ kind: "prisma" }), userId: MEMBER_ID,
    });
  });

  it.each(["assistant", "assistant_due"])(
    "does not read completed independent rows as runnable work behind a blocked %s head",
    async (reason) => {
      const rows = [
        { dedupeKey: "clinical-records.enrichment-requested:synthetic", kind: "clinical-records.enrichment-requested", laneSeq: "5" },
        { dedupeKey: "device-sync.wake:completed", kind: "device-sync.wake", laneSeq: "6" },
      ];
      mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockImplementation(async (input) =>
        rows.find((row) => BigInt(row.laneSeq) > BigInt(input.afterSeq)
          && (!input.modelFreeOnly || row.kind === "device-sync.wake")) ?? null,
      );
      mocks.readHostedMailboxMaxSeqByLane.mockImplementation(async () => [
        { lane: "conversation", maxSeq: "0" },
        { lane: "system", maxSeq: rows.at(-1)!.laneSeq },
      ]);
      const workspace = buildWorkspaceRecord({
        nextWakeAt: FIXED_NOW,
        nextWakeReason: reason,
        nextDefaultProcessingWakeAt: FIXED_NOW,
        nextDefaultProcessingWakeReason: reason,
        systemMailboxProgressGeneration: "7",
        redactedStatusJson: {
          hostedMailboxSystemHandledThroughSeq: "4",
          hostedMailboxSystemImportedSeq: "6",
          hostedMailboxSystemModelFreeWakeAt: null,
          hostedMailboxSystemModelFreeWakeVersion: "4",
        },
      });
      mocks.readHostedWorkspace.mockResolvedValue(workspace);
      mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
        decision: buildUsageLimitExceededGateDecision(), status: "denied",
      });
      const readFacts = async () => parseHostedRuntimeReconciliationFacts(
        await (await reconciliationRoute.GET(requestForFacts(), routeContext())).json(),
      );

      // Repeated reconciliation must not advertise the already imported device
      // row. The default-owned head still owns the same handled prefix.
      for (let cycle = 0; cycle < 3; cycle += 1) {
        const facts = await readFacts();
        expect(facts.workspace?.systemMailboxFrontier).toBe("default_owned");
        expect(facts.workspace?.hostedMailboxSystemHandledThroughSeq).toBe("4");
        expect(facts.blocked).toEqual({
          reason: "ai_usage_denied",
          retryAt: "2026-06-01T00:00:00.000Z",
        });
        vi.advanceTimersByTime(600_000);
      }

      rows.push({ dedupeKey: "device-sync.wake:new", kind: "device-sync.wake", laneSeq: "7" });
      expect((await readFacts()).workspace?.systemMailboxFrontier).toBe("model_free");
      workspace.redactedStatusJson = {
        ...workspace.redactedStatusJson, hostedMailboxSystemImportedSeq: "7",
      };
      expect((await readFacts()).workspace?.systemMailboxFrontier).toBe("default_owned");

      mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ status: "allowed" });
      const restored = await readFacts();
      expect(restored.blocked).toBeNull();
      expect(restored.workspace?.nextDefaultProcessingWakeAt).toBe(FIXED_NOW);
      expect(restored.workspace?.systemMailboxFrontier).toBe("default_owned");
    },
  );

  it.each(["default head", "model-free head", "handled local continuation"])(
    "keeps an imported retry with a %s asleep until its deadline",
    async (scenario) => {
      const retryAt = "2026-05-20T12:05:00.000Z";
      mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
        // The older default head wins the unrestricted generic wake.
        nextWakeAt: FIXED_NOW, nextWakeReason: "assistant",
        nextDefaultProcessingWakeAt: FIXED_NOW,
        nextDefaultProcessingWakeReason: "assistant",
        systemMailboxProgressGeneration: "7",
        redactedStatusJson: {
          hostedMailboxSystemHandledThroughSeq: scenario === "handled local continuation" ? "6" : "4",
          hostedMailboxSystemImportedSeq: "6",
          hostedMailboxSystemModelFreeWakeAt: retryAt,
          hostedMailboxSystemModelFreeWakeVersion: "4",
        },
      }));
      mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
        { lane: "conversation", maxSeq: "0" }, { lane: "system", maxSeq: "6" },
      ]);
      mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockImplementation(async (input) =>
        input.modelFreeOnly ? null : {
          dedupeKey: scenario === "default head" ? "clinical-records.enrichment-requested:synthetic" : "device-sync.wake:imported",
          kind: scenario === "default head" ? "clinical-records.enrichment-requested" : "device-sync.wake", laneSeq: "5",
        },
      );
      mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
        decision: buildUsageLimitExceededGateDecision(), status: "denied",
      });
      const readFacts = async () => parseHostedRuntimeReconciliationFacts(
        await (await reconciliationRoute.GET(requestForFacts(), routeContext())).json(),
      );
      const future = await readFacts();
      expect(future.workspace?.systemMailboxFrontier).toBe(scenario === "default head" ? "default_owned" : null);
      expect(future.blocked?.retryAt).toBe(retryAt);
      vi.setSystemTime(new Date(retryAt));
      expect((await readFacts()).workspace?.systemMailboxFrontier).toBe("model_free");
    },
  );

  it("leaves an imported default head retrying on the runtime's own wake until it is due", async () => {
    // Production shape from 2026-11-12: a group notification kept failing on a
    // Web 500, and default_owned made Temporal rerun the idle container every
    // few seconds between the runtime's one-minute retries.
    const retryAt = "2026-05-20T12:01:00.000Z";
    const rows: { dedupeKey: string; kind: string; laneSeq: string }[] = [
      { dedupeKey: "game-recap:synthetic:sung", kind: "assistant.notification.requested", laneSeq: "5" },
    ];
    const workspace = buildWorkspaceRecord({
      nextWakeAt: retryAt, nextWakeReason: "assistant",
      nextDefaultProcessingWakeAt: retryAt, nextDefaultProcessingWakeReason: "assistant",
      systemMailboxProgressGeneration: "7",
      redactedStatusJson: {
        hostedMailboxSystemHandledThroughSeq: "4", hostedMailboxSystemImportedSeq: "5",
        hostedMailboxSystemModelFreeWakeAt: null, hostedMailboxSystemModelFreeWakeVersion: "4",
      },
    });
    mocks.readHostedWorkspace.mockResolvedValue(workspace);
    mocks.readHostedMailboxMaxSeqByLane.mockImplementation(async () => [
      { lane: "conversation", maxSeq: "0" }, { lane: "system", maxSeq: rows.at(-1)!.laneSeq },
    ]);
    mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockImplementation(async (input) =>
      rows.find((row) => BigInt(row.laneSeq) > BigInt(input.afterSeq)
        && (!input.modelFreeOnly || row.kind === "device-sync.wake")) ?? null,
    );
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ status: "allowed" });
    const readFacts = async () => parseHostedRuntimeReconciliationFacts(
      await (await reconciliationRoute.GET(requestForFacts(), routeContext())).json(),
    );

    const waiting = await readFacts();
    expect(waiting.workspace?.systemMailboxFrontier).toBeNull();
    expect(waiting.workspace?.nextDefaultProcessingWakeAt).toBe(retryAt);
    expect(waiting.workspace?.hostedMailboxSystemHandledThroughSeq).toBe("4");

    // A legacy checkpoint cannot vouch for the retry, so it keeps default_owned.
    workspace.redactedStatusJson = { ...workspace.redactedStatusJson, hostedMailboxSystemModelFreeWakeVersion: "3" };
    expect((await readFacts()).workspace?.systemMailboxFrontier).toBe("default_owned");
    workspace.redactedStatusJson = { ...workspace.redactedStatusJson, hostedMailboxSystemModelFreeWakeVersion: "4" };

    // A fresh default row behind the retrying head is runnable now.
    rows.push({ dedupeKey: "assistant.ask.completed:synthetic", kind: "assistant.ask.completed", laneSeq: "6" });
    expect((await readFacts()).workspace?.systemMailboxFrontier).toBe("default_owned");
    rows.pop();

    vi.setSystemTime(new Date(retryAt));
    expect((await readFacts()).workspace?.systemMailboxFrontier).toBe("default_owned");
  });

  it.each(["member.action.requested", "member.preferences.updated", "clinical-records.sync-requested"])(
    "only projects fresh %s as independent after a confirmed denial", async (kind) => {
      mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
        nextWakeAt: FIXED_NOW, nextWakeReason: "assistant",
        nextDefaultProcessingWakeAt: FIXED_NOW, nextDefaultProcessingWakeReason: "assistant",
        systemMailboxProgressGeneration: "7",
        redactedStatusJson: { hostedMailboxSystemHandledThroughSeq: "4", hostedMailboxSystemImportedSeq: "4",
          hostedMailboxSystemModelFreeWakeAt: null, hostedMailboxSystemModelFreeWakeVersion: "4" },
      }));
      mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
        { lane: "conversation", maxSeq: "0" }, { lane: "system", maxSeq: "5" },
      ]);
      mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockImplementation(async (input) =>
        input.modelFreeOnly && !input.assistantExecutionBlocked ? null
          : { dedupeKey: `${kind}:synthetic`, kind, laneSeq: "5" },
      );
      const readFacts = async () => parseHostedRuntimeReconciliationFacts(await (await reconciliationRoute.GET(requestForFacts(), routeContext())).json());
      mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ status: "allowed" });
      expect((await readFacts()).workspace?.systemMailboxFrontier).toBe("default_owned");
      expect(mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mock.calls.every(([input]) => input.assistantExecutionBlocked !== true)).toBe(true);
      mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ decision: buildUsageLimitExceededGateDecision(), status: "denied" });
      const denied = await readFacts();
      expect(denied.blocked?.reason).toBe("ai_usage_denied");
      expect(denied.workspace?.systemMailboxFrontier).toBe("model_free");
      expect(mocks.readHostedMailboxFirstLiveSystemItemAfterSeq).toHaveBeenLastCalledWith(
        expect.objectContaining({ afterSeq: "4", modelFreeOnly: true, assistantExecutionBlocked: true }),
      );
    },
  );

  it.each(["member.action.requested", "member.preferences.updated", "clinical-records.sync-requested"])(
    "keeps new-Web/old-runner imported %s dormant after an authoritative empty model-free projection", async (kind) => {
      mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
        nextWakeAt: FIXED_NOW, nextWakeReason: "assistant",
        nextDefaultProcessingWakeAt: FIXED_NOW, nextDefaultProcessingWakeReason: "assistant",
        systemMailboxProgressGeneration: "7",
        redactedStatusJson: { hostedMailboxSystemHandledThroughSeq: "4", hostedMailboxSystemImportedSeq: "5",
          hostedMailboxSystemModelFreeWakeAt: null, hostedMailboxSystemModelFreeWakeVersion: "4" },
      }));
      mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
        { lane: "conversation", maxSeq: "0" }, { lane: "system", maxSeq: "5" },
      ]);
      mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockImplementation(async (input) =>
        BigInt(input.afterSeq) < 5n ? { dedupeKey: `${kind}:synthetic`, kind, laneSeq: "5" } : null,
      );
      mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ decision: buildUsageLimitExceededGateDecision(), status: "denied" });
      for (const elapsedMinutes of [0, 20, 40]) {
        vi.setSystemTime(new Date(Date.parse(FIXED_NOW) + elapsedMinutes * 60_000));
        const facts = parseHostedRuntimeReconciliationFacts(await (await reconciliationRoute.GET(requestForFacts(), routeContext())).json());
        expect(facts.workspace?.systemMailboxFrontier).toBeNull();
        expect(facts.blocked?.reason).toBe("ai_usage_denied");
        expect(facts.blocked?.retryAt).toBe("2026-06-01T00:00:00.000Z");
        expect(mocks.readHostedMailboxFirstLiveSystemItemAfterSeq).toHaveBeenLastCalledWith(
          expect.objectContaining({ afterSeq: "5", modelFreeOnly: true, assistantExecutionBlocked: true }),
        );
      }
    },
  );

  it.each([
    {},
    { hostedMailboxSystemModelFreeWakeAt: null },
    { hostedMailboxSystemModelFreeWakeAt: null, hostedMailboxSystemModelFreeWakeVersion: "3" },
  ])("preserves the base handled-prefix lookup for absent or carried-forward status %j", async (status) => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextWakeAt: FIXED_NOW, nextWakeReason: "assistant",
      redactedStatusJson: {
        hostedMailboxSystemHandledThroughSeq: "4", hostedMailboxSystemImportedSeq: "6",
        ...status,
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: "0" }, { lane: "system", maxSeq: "6" },
    ]);
    mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockImplementation(async (input) =>
      input.modelFreeOnly
        ? BigInt(input.afterSeq) < 6n
          ? { dedupeKey: "device-sync.wake:imported", kind: "device-sync.wake", laneSeq: "6" }
          : null
        : { dedupeKey: "clinical-records.enrichment-requested:synthetic", kind: "clinical-records.enrichment-requested", laneSeq: "5" },
    );
    const facts = parseHostedRuntimeReconciliationFacts(
      await (await reconciliationRoute.GET(requestForFacts(), routeContext())).json(),
    );
    expect(facts.workspace?.systemMailboxFrontier).toBe("model_free");
    expect(mocks.readHostedMailboxFirstLiveSystemItemAfterSeq).toHaveBeenLastCalledWith(
      expect.objectContaining({ afterSeq: "4", modelFreeOnly: true }),
    );
  });

  it("uses zero as the system handled frontier when no checkpoint exists", async () => {
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: "0" },
      { lane: "system", maxSeq: "1" },
    ]);
    mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockResolvedValue({
      dedupeKey: "runtime.maintenance-requested:item",
      kind: "runtime.maintenance-requested",
      laneSeq: "1",
    });

    const { facts } = await readReconciliationFacts();

    expect(facts.workspace?.systemMailboxFrontier).toBe("model_free");
    expect(mocks.readHostedMailboxFirstLiveSystemItemAfterSeq).toHaveBeenCalledWith(
      expect.objectContaining({ afterSeq: "0" }),
    );
  });

  it("prioritizes an unimported member action ahead of a due model-free wake or device-sync head when AI is allowed", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextWakeAt: FIXED_NOW,
      nextWakeReason: "device_sync_reconcile",
      nextDefaultProcessingWakeAt: null,
      nextDefaultProcessingWakeReason: null,
      systemMailboxProgressGeneration: "7",
      redactedStatusJson: {
        hostedMailboxSystemHandledThroughSeq: "4",
        hostedMailboxSystemImportedSeq: "5",
        hostedMailboxSystemModelFreeWakeAt: FIXED_NOW,
        hostedMailboxSystemModelFreeWakeVersion: "4",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: "0" },
      { lane: "system", maxSeq: "6" },
    ]);
    mocks.readHostedMailboxFirstLiveMemberActionAfterSeq.mockResolvedValue({ laneSeq: "6" });
    mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockResolvedValue({
      dedupeKey: "device-sync.wake:synthetic",
      kind: "device-sync.wake",
      laneSeq: "5",
    });

    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ status: "allowed" });
    const allowed = await readReconciliationFacts();
    expect(allowed.facts.workspace?.systemMailboxFrontier).toBe("default_owned");
    expect(mocks.readHostedMailboxFirstLiveMemberActionAfterSeq).toHaveBeenCalledWith({
      afterSeq: "5",
      at: new Date(FIXED_NOW),
      prisma: expect.objectContaining({ kind: "prisma" }),
      userId: MEMBER_ID,
    });

    // When AI is blocked by a confirmed usage denial, member actions stay on the model-free lane.
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextWakeAt: FIXED_NOW,
      nextWakeReason: "assistant",
      nextDefaultProcessingWakeAt: FIXED_NOW,
      nextDefaultProcessingWakeReason: "assistant",
      systemMailboxProgressGeneration: "7",
      redactedStatusJson: {
        hostedMailboxSystemHandledThroughSeq: "4",
        hostedMailboxSystemImportedSeq: "5",
        hostedMailboxSystemModelFreeWakeAt: FIXED_NOW,
        hostedMailboxSystemModelFreeWakeVersion: "4",
      },
    }));
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: buildUsageLimitExceededGateDecision(),
      status: "denied",
    });
    const denied = await readReconciliationFacts();
    expect(denied.facts.workspace?.systemMailboxFrontier).toBe("model_free");
  });

  it("does not re-advertise an already-imported member action behind a retrying model-free head", async () => {
    const retryAt = "2026-05-20T12:05:00.000Z";
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextWakeAt: retryAt,
      nextWakeReason: "device_sync_reconcile",
      nextDefaultProcessingWakeAt: null,
      nextDefaultProcessingWakeReason: null,
      systemMailboxProgressGeneration: "7",
      redactedStatusJson: {
        hostedMailboxSystemHandledThroughSeq: "3",
        hostedMailboxSystemImportedSeq: "5",
        hostedMailboxSystemModelFreeWakeAt: retryAt,
        hostedMailboxSystemModelFreeWakeVersion: "4",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: "0" },
      { lane: "system", maxSeq: "5" },
    ]);
    mocks.readHostedMailboxFirstLiveMemberActionAfterSeq.mockResolvedValue({ laneSeq: "5" });
    mocks.readHostedMailboxFirstLiveSystemItemAfterSeq.mockImplementation(async (input) =>
      input.modelFreeOnly
        ? null
        : { dedupeKey: "device-sync.wake:synthetic", kind: "device-sync.wake", laneSeq: "4" },
    );
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ status: "allowed" });

    const { facts } = await readReconciliationFacts();
    expect(facts.workspace?.systemMailboxFrontier).toBeNull();
    expect(mocks.readHostedMailboxFirstLiveMemberActionAfterSeq).not.toHaveBeenCalled();
  });

  it("authorizes fresh conversation work even while system import is pending", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      {
        lane: "conversation",
        maxSeq: "3",
      },
      {
        lane: "system",
        maxSeq: "1",
      },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ status: "allowed" });

    const { facts } = await readReconciliationFacts();

    expect(facts.blocked).toBeNull();
    expect(mocks.resolveHostedRuntimeAiUsageGate).toHaveBeenCalledWith({
      mode: "read_first",
      now: new Date(FIXED_NOW),
      userId: MEMBER_ID,
    });
  });

  it("keeps a future inbox media retention wake when assistant work is AI-denied", async () => {
    const retentionWakeAt = "2026-05-20T12:14:00.000Z";
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      inboxMediaRetentionWakeAt: retentionWakeAt,
      nextWakeAt: FIXED_NOW,
      nextWakeReason: "assistant_due",
    }));
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: buildHostedAccessInactiveUsageGateDecision(),
      status: "denied",
    });

    const { response, facts } = await readReconciliationFacts();

    expect(response.status).toBe(200);
    expect(facts.blocked).toEqual({
      reason: "ai_usage_denied",
      retryAt: retentionWakeAt,
    });
    expect(facts.workspace).toMatchObject({
      inboxMediaRetentionWakeAt: retentionWakeAt,
      nextWakeAt: FIXED_NOW,
      nextWakeReason: "assistant_due",
    });
    expect(mocks.resolveHostedRuntimeAiUsageGate).toHaveBeenCalledWith({
      mode: "read_first",
      now: new Date(FIXED_NOW),
      userId: MEMBER_ID,
    });
  });

  it.each([
    {
      scenario: "due delivery without conversation work",
      wakeAt: FIXED_NOW,
      conversationMax: "2",
      blocked: null,
      usageReads: 0,
    },
    {
      scenario: "future delivery ahead of the usage horizon",
      wakeAt: "2026-05-20T12:05:00.000Z",
      conversationMax: "3",
      blocked: "ai_usage_denied",
      usageReads: 1,
    },
    {
      scenario: "due delivery ahead of denied conversation work",
      wakeAt: FIXED_NOW,
      conversationMax: "3",
      blocked: null,
      usageReads: 0,
    },
  ])("preserves model-free delivery scheduling: $scenario", async ({ wakeAt, conversationMax, blocked, usageReads }) => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextWakeAt: wakeAt,
      nextWakeReason: HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: conversationMax },
      { lane: "system", maxSeq: "0" },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: buildUsageLimitExceededGateDecision(),
      status: "denied",
    });

    const { response, facts } = await readReconciliationFacts();

    expect(response.status).toBe(200);
    expect(facts.blocked).toEqual(blocked === null ? null : {
      reason: blocked,
      retryAt: wakeAt,
    });
    expect(facts.workspace).toMatchObject({
      nextWakeAt: wakeAt,
      nextWakeReason: HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
    });
    expect(mocks.resolveHostedRuntimeAiUsageGate).toHaveBeenCalledTimes(usageReads);
    expect(mocks.tryMarkHostedMailboxConversationAiUsageDenied).toHaveBeenCalledTimes(usageReads);
  });

  it.each(["allowed", "health_data_consent_withdrawn"] as const)(
    "preserves authoritative admission when usage status is %s",
    async (status) => {
      mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
        { lane: "conversation", maxSeq: "1" },
      ]);
      mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ status });

      const { response, facts } = await readReconciliationFacts();

      expect(response.status).toBe(200);
      expect(facts.blocked?.reason ?? null).toBe(
        status === "allowed" ? null : "health_data_consent_withdrawn",
      );
      expect(mocks.resolveHostedRuntimeAiUsageGate).toHaveBeenCalledWith({
        mode: "read_first",
        now: new Date(FIXED_NOW),
        userId: MEMBER_ID,
      });
      expect(mocks.tryMarkHostedMailboxConversationAiUsageDenied).not.toHaveBeenCalled();
    },
  );

  it("retries the current capacity-epoch Linq usage-limit notice from the denied gate", async () => {
    const deniedDecision = buildUsageLimitExceededGateDecision();
    const linkedNotice =
      `${deniedDecision.userNotice.message}\n\nAdd usage: ` +
      "https://www.withmurph.ai/settings?addUsage=true#subscription";
    mocks.projectHostedAiUsageLimitNoticeForDelivery
      .mockRejectedValueOnce(new Error("mandatory recovery URL unavailable"))
      .mockResolvedValueOnce(linkedNotice);
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: "3" },
      { lane: "system", maxSeq: "0" },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: deniedDecision,
      status: "denied",
    });
    mocks.readHostedMailboxLatestPendingConversationItem.mockResolvedValue(
      buildPendingConversationItem(),
    );
    const routeAuthority = {
      accountLookupKey: "hbidx:phone:v1:line_runtime_denied",
      channel: "linq" as const,
      containerMemberId: MEMBER_ID,
      threadId: "chat_runtime_denied",
    };
    mocks.decodeHostedMailboxStoredPayload.mockResolvedValue(buildLinqConversationWake({
      routeAuthority,
    }));
    mocks.sendClaimedHostedAiUsageLimitNoticeToLinqChat.mockResolvedValue({
      status: "sent",
    });

    const firstResponse = await reconciliationRoute.GET(
      requestForFacts(),
      routeContext(),
    );
    const retryResponse = await reconciliationRoute.GET(
      requestForFacts(),
      routeContext(),
    );

    expect(firstResponse.status).toBe(500);
    expect(retryResponse.status).toBe(200);
    expect(
      mocks.tryMarkHostedMailboxConversationAiUsageDenied,
    ).toHaveBeenCalledTimes(2);
    expect(
      mocks.tryMarkHostedMailboxConversationAiUsageDenied.mock
        .invocationCallOrder[0],
    ).toBeLessThan(
      mocks.sendClaimedHostedAiUsageLimitNoticeToLinqChat.mock
        .invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(mocks.projectHostedAiUsageLimitNoticeForDelivery).toHaveBeenCalledTimes(2);
    expect(mocks.sendClaimedHostedAiUsageLimitNoticeToLinqChat)
      .toHaveBeenCalledExactlyOnceWith({
        chatId: "chat_runtime_denied",
        claimToken: {
          periodStart: deniedDecision.periodStart.toISOString(),
          planResetAt: null,
          sentAt: FIXED_NOW,
          usageCreditLedgerVersion: "3",
        },
        memberId: MEMBER_ID,
        message: linkedNotice,
        noticeCode: deniedDecision.userNotice.code,
        occurredAt: FIXED_NOW,
        prisma: expect.objectContaining({ kind: "prisma" }),
        replyToMessageId: "msg_runtime_denied",
        routeAuthority,
        sourceEventId: "linq_event_runtime_denied",
      });
    expect(mocks.projectHostedAiUsageLimitNoticeForDelivery)
      .toHaveBeenLastCalledWith({
      memberId: MEMBER_ID,
      message: deniedDecision.userNotice.message,
      noticeCode: deniedDecision.userNotice.code,
      prisma: expect.objectContaining({ kind: "prisma" }),
    });
  });

  it("retries the current capacity-epoch Telegram usage-limit notice from the denied gate", async () => {
    const deniedDecision = buildUsageLimitExceededGateDecision();
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: "3" },
      { lane: "system", maxSeq: "0" },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: deniedDecision,
      status: "denied",
    });
    mocks.readHostedMailboxLatestPendingConversationItem.mockResolvedValue(
      buildPendingConversationItem(),
    );
    mocks.decodeHostedMailboxStoredPayload.mockResolvedValue(buildTelegramConversationWake());
    mocks.sendClaimedHostedAiUsageLimitNoticeToTelegramThread.mockResolvedValue({
      status: "sent",
    });

    const response = await reconciliationRoute.GET(
      requestForFacts(),
      routeContext(),
    );

    expect(response.status).toBe(200);
    expect(mocks.sendClaimedHostedAiUsageLimitNoticeToTelegramThread).toHaveBeenCalledWith({
      memberId: MEMBER_ID,
      message: deniedDecision.userNotice.message,
      noticeCode: deniedDecision.userNotice.code,
      periodStart: deniedDecision.periodStart,
      prisma: expect.objectContaining({ kind: "prisma" }),
      replyToMessageId: "7000",
      sentAt: new Date(FIXED_NOW),
      sourceEventId: "telegram_event_runtime_denied",
      target: "telegram_chat_runtime_denied:business:biz-42:dm-topic:9",
      usageCreditLedgerVersion: 3n,
    });
  });

  it("schedules the Telegram notice retry returned by the durable claim", async () => {
    const deniedDecision = buildUsageLimitExceededGateDecision();
    const retryAt = new Date("2026-05-20T12:05:00.000Z");
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: "3" },
      { lane: "system", maxSeq: "0" },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: deniedDecision,
      status: "denied",
    });
    mocks.readHostedMailboxLatestPendingConversationItem.mockResolvedValue(
      buildPendingConversationItem(),
    );
    mocks.decodeHostedMailboxStoredPayload.mockResolvedValue(buildTelegramConversationWake());
    mocks.sendClaimedHostedAiUsageLimitNoticeToTelegramThread.mockResolvedValue({
      retryAt,
      status: "in_flight",
    });

    const { facts } = await readReconciliationFacts();

    expect(facts.blocked).toEqual({
      reason: "ai_usage_denied",
      retryAt: retryAt.toISOString(),
    });
  });

  it("selects the latest pending conversation row for the current Linq notice", async () => {
    const deniedDecision = buildUsageLimitExceededGateDecision();
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      {
        lane: "conversation",
        maxSeq: "13",
      },
      {
        lane: "system",
        maxSeq: "0",
      },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: deniedDecision,
      status: "denied",
    });
    mocks.readHostedMailboxLatestPendingConversationItem.mockResolvedValue(
      buildPendingConversationItem({ laneSeq: "13" }),
    );
    const routeAuthority = {
      accountLookupKey: "hbidx:phone:v1:line_runtime_denied",
      channel: "linq" as const,
      containerMemberId: MEMBER_ID,
      threadId: "chat_runtime_denied",
    };
    mocks.decodeHostedMailboxStoredPayload.mockResolvedValue(
      buildLinqConversationWake({ routeAuthority }),
    );
    mocks.sendClaimedHostedAiUsageLimitNoticeToLinqChat.mockResolvedValue({
      status: "sent",
    });

    const { facts } = await readReconciliationFacts();

    expect(facts.blocked).toEqual({
      reason: "ai_usage_denied",
      retryAt: deniedDecision.retryAfter.toISOString(),
    });
    expect(mocks.readHostedMailboxLatestPendingConversationItem).toHaveBeenNthCalledWith(1, {
      afterSeq: "2",
      prisma: expect.objectContaining({ kind: "prisma" }),
      userId: MEMBER_ID,
    });
    expect(mocks.sendClaimedHostedAiUsageLimitNoticeToLinqChat).toHaveBeenCalledTimes(1);
  });

  it("ignores a pending notice row that does not advance past the replay floor", async () => {
    const deniedDecision = buildUsageLimitExceededGateDecision();
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      {
        lane: "conversation",
        maxSeq: "3",
      },
      {
        lane: "system",
        maxSeq: "0",
      },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: deniedDecision,
      status: "denied",
    });
    mocks.readHostedMailboxLatestPendingConversationItem.mockResolvedValue(
      buildPendingConversationItem({ laneSeq: "2" }),
    );

    const { facts } = await readReconciliationFacts();

    expect(facts.blocked).toEqual({
      reason: "ai_usage_denied",
      retryAt: deniedDecision.retryAfter.toISOString(),
    });
    expect(mocks.readHostedMailboxLatestPendingConversationItem).toHaveBeenCalledWith({
      afterSeq: "2",
      prisma: expect.objectContaining({ kind: "prisma" }),
      userId: MEMBER_ID,
    });
    expect(mocks.decodeHostedMailboxStoredPayload).not.toHaveBeenCalled();
    expect(mocks.sendClaimedHostedAiUsageLimitNoticeToLinqChat).not.toHaveBeenCalled();
  });

  it("does not gate replay-only conversation lag above local import but at or below consumed", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "0",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      {
        lane: "conversation",
        maxSeq: "250",
      },
      {
        lane: "system",
        maxSeq: "1",
      },
    ]);
    mocks.readHostedMailboxConsumedSeqByLane.mockResolvedValue([
      {
        consumedSeq: "250",
        lane: "conversation",
      },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: buildHostedAccessInactiveUsageGateDecision(),
      status: "denied",
    });

    const { facts } = await readReconciliationFacts();

    expect(facts.blocked).toBeNull();
    expect(mocks.resolveHostedRuntimeAiUsageGate).not.toHaveBeenCalled();
    expect(mocks.readHostedMailboxLatestPendingConversationItem).not.toHaveBeenCalled();
  });

  it("selects usage-limit notice conversations above the consumed replay floor", async () => {
    const deniedDecision = buildUsageLimitExceededGateDecision();
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "0",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      {
        lane: "conversation",
        maxSeq: "251",
      },
      {
        lane: "system",
        maxSeq: "0",
      },
    ]);
    mocks.readHostedMailboxConsumedSeqByLane.mockResolvedValue([
      {
        consumedSeq: "250",
        lane: "conversation",
      },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: deniedDecision,
      status: "denied",
    });
    mocks.readHostedMailboxLatestPendingConversationItem.mockResolvedValue(
      buildPendingConversationItem({
        laneSeq: "251",
      }),
    );
    mocks.decodeHostedMailboxStoredPayload.mockResolvedValue(buildLinqConversationWake());
    mocks.sendClaimedHostedAiUsageLimitNoticeToLinqChat.mockResolvedValue({
      status: "sent",
    });

    const { facts } = await readReconciliationFacts();

    expect(facts.blocked).toEqual({
      reason: "ai_usage_denied",
      retryAt: deniedDecision.retryAfter.toISOString(),
    });
    expect(mocks.readHostedMailboxLatestPendingConversationItem).toHaveBeenCalledWith({
      afterSeq: "250",
      prisma: expect.objectContaining({ kind: "prisma" }),
      userId: MEMBER_ID,
    });
  });

  it("does not retry usage-limit delivery for read-only status checks", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      { lane: "conversation", maxSeq: "3" },
      { lane: "system", maxSeq: "0" },
    ]);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: buildUsageLimitExceededGateDecision(),
      status: "denied",
    });

    const {
      readHostedRuntimeReconciliationFacts,
    } = await import("../src/lib/hosted-orchestration/runtime-reconciliation-facts");
    const facts = await readHostedRuntimeReconciliationFacts({
      decisionSource: "status",
      usageGateMode: "read_only",
      userId: MEMBER_ID,
    });

    expect(facts.blocked?.reason).toBe("ai_usage_denied");
    expect(mocks.readHostedMailboxLatestPendingConversationItem).not.toHaveBeenCalled();
    expect(mocks.sendClaimedHostedAiUsageLimitNoticeToLinqChat).not.toHaveBeenCalled();
    expect(mocks.sendClaimedHostedAiUsageLimitNoticeToTelegramThread).not.toHaveBeenCalled();
  });

  it("does not gate future model-capable workspace wakes", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextWakeAt: "2026-05-20T12:05:00.000Z",
      nextWakeReason: "assistant_due",
    }));

    const { facts } = await readReconciliationFacts();

    expect(facts.blocked).toBeNull();
    expect(mocks.resolveHostedRuntimeAiUsageGate).not.toHaveBeenCalled();
  });

  it("AI-gates a due default-processing wake hidden behind an earlier system wake", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextDefaultProcessingWakeAt: "2026-05-20T11:59:59.000Z",
      nextDefaultProcessingWakeReason: "assistant_due",
      nextWakeAt: "2026-05-20T11:59:00.000Z",
      nextWakeReason: "device-sync.reconcile",
      systemMailboxProgressGeneration: "7",
    }));
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: buildUsageLimitExceededGateDecision(),
      status: "denied",
    });

    const { response, facts } = await readReconciliationFacts();

    expect(response.status).toBe(200);
    expect(facts.blocked?.reason).toBe("ai_usage_denied");
    expect(facts.workspace).toMatchObject({
      nextDefaultProcessingWakeAt: "2026-05-20T11:59:59.000Z",
      nextDefaultProcessingWakeReason: "assistant_due",
      nextWakeAt: "2026-05-20T11:59:00.000Z",
      nextWakeReason: "device-sync.reconcile",
      systemMailboxProgressGeneration: "7",
    });
    expect(mocks.resolveHostedRuntimeAiUsageGate).toHaveBeenCalledWith({
      mode: "read_first",
      now: new Date(FIXED_NOW),
      userId: MEMBER_ID,
    });
  });

  it("does not block thread-container runtime facts when an active participant keeps an inactive-owner group alive", async () => {
    mocks.hostedMemberFindUnique.mockResolvedValue(buildMemberAccessRecord({
      billingStatus: "not_started",
      threadContainer: {
        owner: {
          accountGroupMemberships: [],
          billingStatus: "paused",
          suspendedAt: null,
        },
      },
    }));
    mocks.hostedThreadContainerParticipantFindFirst.mockResolvedValue({
      participantMemberId: "member_active_participant",
    });

    const { response, facts } = await readReconciliationFacts();

    expect(response.status).toBe(200);
    expect(facts.blocked).toBeNull();
    expect(mocks.hostedThreadContainerParticipantFindFirst).toHaveBeenCalledWith({
      select: {
        participantMemberId: true,
      },
      where: expect.objectContaining({
        containerMemberId: MEMBER_ID,
        removedAt: null,
      }),
    });
  });

  it.each(["allowed", "denied"] as const)(
    "admits default work independently of dormant Linq engagement with %s usage",
    async (usageStatus) => {
      mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
        nextDefaultProcessingWakeAt: "2026-05-20T11:59:59.000Z",
        nextDefaultProcessingWakeReason: "assistant_due",
        nextWakeAt: "2026-05-20T13:00:00.000Z",
        nextWakeReason: "device-sync.reconcile",
        systemMailboxProgressGeneration: "7",
      }));
      mocks.hasHostedMemberEstablishedLinqHomeRoute.mockResolvedValue(true);
      mocks.hasHostedLinqInboundWithinDays.mockResolvedValue(false);
      mocks.hasHostedMailboxAutomationEngagementSince.mockResolvedValue(false);
      mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue(
        usageStatus === "allowed"
          ? { status: "allowed" }
          : { decision: buildUsageLimitExceededGateDecision(), status: "denied" },
      );

      const { response, facts } = await readReconciliationFacts();
      expect(response.status).toBe(200);
      expect(facts.blocked?.reason ?? null).toBe(
        usageStatus === "allowed" ? null : "ai_usage_denied",
      );
      expect(mocks.hasHostedMemberEstablishedLinqHomeRoute).not.toHaveBeenCalled();
      expect(mocks.hasHostedLinqInboundWithinDays).not.toHaveBeenCalled();
      expect(mocks.hasHostedMailboxAutomationEngagementSince).not.toHaveBeenCalled();
      expect(mocks.resolveHostedRuntimeAiUsageGate).toHaveBeenCalledWith({
        mode: "read_first", now: new Date(FIXED_NOW), userId: MEMBER_ID,
      });
    },
  );

  it("keeps deterministic system import admissible while model work is denied", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextWakeAt: "2026-05-20T11:59:59.000Z",
      nextWakeReason: "assistant_due",
      redactedStatusJson: {
        conversationImportedSeq: "0",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      {
        lane: "conversation",
        maxSeq: "1",
      },
      {
        lane: "system",
        maxSeq: "1",
      },
    ]);
    mocks.hasHostedMemberEstablishedLinqHomeRoute.mockResolvedValue(true);
    mocks.hasHostedLinqInboundWithinDays.mockResolvedValue(false);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({
      decision: buildUsageLimitExceededGateDecision(),
      status: "denied",
    });

    const { facts } = await readReconciliationFacts();

    expect(facts.blocked?.reason).toBe("ai_usage_denied");
    expect(facts.mailboxLag).toContainEqual({
      importedSeq: "0",
      lag: "1",
      lane: "system",
      maxSeq: "1",
    });
    expect(facts.mailboxLag).toContainEqual({
      importedSeq: "0",
      lag: "1",
      lane: "conversation",
      maxSeq: "1",
    });
    expect(mocks.resolveHostedRuntimeAiUsageGate).toHaveBeenCalledOnce();
  });

  it("never pauses fresh conversation mailbox lag for engagement", async () => {
    mocks.readHostedWorkspace.mockResolvedValue(buildWorkspaceRecord({
      nextWakeAt: "2026-05-20T11:59:59.000Z",
      nextWakeReason: "assistant_due",
      redactedStatusJson: {
        conversationImportedSeq: "2",
        systemImportedSeq: "0",
      },
    }));
    mocks.readHostedMailboxMaxSeqByLane.mockResolvedValue([
      {
        lane: "conversation",
        maxSeq: "3",
      },
      {
        lane: "system",
        maxSeq: "0",
      },
    ]);
    mocks.hasHostedMemberEstablishedLinqHomeRoute.mockResolvedValue(true);
    mocks.hasHostedLinqInboundWithinDays.mockResolvedValue(false);
    mocks.resolveHostedRuntimeAiUsageGate.mockResolvedValue({ status: "allowed" });

    const { facts } = await readReconciliationFacts();

    expect(facts.blocked).toBeNull();
    expect(mocks.hasHostedMemberEstablishedLinqHomeRoute).not.toHaveBeenCalled();
    expect(mocks.hasHostedLinqInboundWithinDays).not.toHaveBeenCalled();
    expect(mocks.resolveHostedRuntimeAiUsageGate).toHaveBeenCalledWith({
      mode: "read_first",
      now: new Date(FIXED_NOW),
      userId: MEMBER_ID,
    });
  });

  it("blocks inactive members while preserving workspace facts", async () => {
    mocks.readHostedMemberCoreState.mockResolvedValue(buildActiveMemberRecord({
      billingStatus: "not_started",
    }));
    mocks.hostedMemberFindUnique.mockResolvedValue(buildMemberAccessRecord({
      billingStatus: "not_started",
    }));

    const { facts } = await readReconciliationFacts();

    expect(facts).toEqual({
      blocked: {
        reason: "user_not_active",
        retryAt: null,
      },
      mailboxLag: [],
      workspace: {
        inboxMediaRetentionWakeAt: null,
        nextWakeAt: null,
        nextWakeReason: null,
        systemMailboxFrontier: null,
        version: "4",
      },
    });
    expect(mocks.readHostedMemberCoreState).not.toHaveBeenCalled();
    expect(mocks.readHostedMailboxMaxSeqByLane).not.toHaveBeenCalled();
    expect(mocks.hostedMemberFindUnique).toHaveBeenCalledTimes(1);
  });
});

async function readReconciliationFacts(search = "") {
  const response = await reconciliationRoute.GET(requestForFacts(search), routeContext());
  const facts = parseHostedRuntimeReconciliationFacts(await response.json());
  return { response, facts };
}

function requestForFacts(search = ""): Request {
  return new Request(
    `https://join.example.test/api/internal/hosted-orchestration/users/${
      encodeURIComponent(MEMBER_ID)
    }/reconciliation-facts${search}`,
    { method: "GET" },
  );
}

function buildHostedAccessInactiveUsageGateDecision() {
  return {
    allowed: false,
    billingPlanCode: "launch_monthly",
    limitUsdMicros: 10_000_000n,
    memberId: MEMBER_ID,
    periodEnd: new Date("2026-07-01T00:00:00.000Z"),
    periodStart: new Date("2026-06-01T00:00:00.000Z"),
    reason: "hosted_access_inactive",
    remainingUsdMicros: 10_000_000n,
    retryAfter: new Date("2026-07-01T00:00:00.000Z"),
    spentUsdMicros: 0n,
    userNotice: null,
  };
}

function buildUsageLimitExceededGateDecision() {
  return {
    allowed: false,
    allowanceSource: "direct_paid_member_plan" as const,
    billingPlanCode: "launch_monthly",
    limitUsdMicros: 10_000_000n,
    memberId: MEMBER_ID,
    periodEnd: new Date("2026-06-01T00:00:00.000Z"),
    periodStart: new Date("2026-05-01T00:00:00.000Z"),
    reason: "ai_usage_limit_exceeded" as const,
    remainingUsdMicros: 0n,
    retryAfter: new Date("2026-06-01T00:00:00.000Z"),
    spentUsdMicros: 10_000_000n,
    usageCreditBalanceUsdMicros: 0n,
    usageCreditLedgerVersion: 3n,
    userNotice: {
      code: "pulse_upgrade_edge" as const,
      message: "You've reached your Murph usage limit. Add more usage in Settings.",
    },
  };
}

function buildPendingConversationItem(overrides: Partial<{
  laneSeq: string;
}> = {}) {
  return {
    createdAt: FIXED_NOW,
    dedupeKey: "linq_event_runtime_denied",
    expiresAt: null,
    id: "mailbox_runtime_denied",
    kind: "conversation.message",
    lane: "conversation",
    laneSeq: overrides.laneSeq ?? "3",
    occurredAt: FIXED_NOW,
    payloadBytes: 256,
    payloadInlineCiphertext: "ciphertext",
    payloadRef: null,
    payloadSchema: "murph.hosted-mailbox.item.v1",
    updatedAt: FIXED_NOW,
    userId: MEMBER_ID,
  };
}

function buildLinqConversationWake(overrides: Partial<{
  routeAuthority: {
    accountLookupKey: string;
    channel: "linq";
    containerMemberId: string;
    threadId: string;
  } | null;
}> = {}) {
  return {
    eventId: "linq_event_runtime_denied",
    kind: "conversation.message",
    message: {
      channel: "linq",
      contactKind: "phone",
      contactLookupKey: "contact_lookup",
      linqMessage: {
        chatId: "chat_runtime_denied",
        from: "+15550000000",
        isFromMe: false,
        messageId: "msg_runtime_denied",
        parts: [
          {
            type: "text",
            value: "hello",
          },
        ],
      },
      phoneLookupKey: "contact_lookup",
      ...(overrides.routeAuthority === undefined
        ? {}
        : { routeAuthority: overrides.routeAuthority }),
    },
    occurredAt: FIXED_NOW,
    userId: MEMBER_ID,
  };
}

function buildTelegramConversationWake() {
  return {
    eventId: "telegram_event_runtime_denied",
    kind: "conversation.message",
    message: {
      channel: "telegram",
      telegramMessage: {
        messageId: "7000",
        schema: "murph.hosted-telegram-message.v1",
        text: "hello",
        threadId: "telegram_chat_runtime_denied:business:biz-42:dm-topic:9",
      },
    },
    occurredAt: FIXED_NOW,
    userId: MEMBER_ID,
  };
}

function routeContext(): { params: Promise<{ userId: string }> } {
  return {
    params: Promise.resolve({
      userId: MEMBER_ID,
    }),
  };
}

function noMailboxBacklog() {
  return [
    {
      lane: "system",
      maxSeq: "0",
    },
    {
      lane: "conversation",
      maxSeq: "0",
    },
  ];
}

function buildActiveMemberRecord(overrides: Partial<{
  billingStatus: string;
  suspendedAt: Date | null;
}> = {}) {
  return {
    billingStatus: "active",
    createdAt: new Date(FIXED_NOW),
    id: MEMBER_ID,
    suspendedAt: null,
    updatedAt: new Date(FIXED_NOW),
    ...overrides,
  };
}

function createPrismaClientStub() {
  return {
    hostedAccountGroupMembership: {
      count: vi.fn(async () => 0),
      findFirst: vi.fn(async () => null),
    },
    hostedMember: {
      findUnique: mocks.hostedMemberFindUnique,
    },
    hostedConsentGrant: {
      findUnique: mocks.hostedConsentGrantFindUnique,
    },
    hostedThreadContainerParticipant: {
      findFirst: mocks.hostedThreadContainerParticipantFindFirst,
    },
    kind: "prisma",
  };
}

function buildMemberAccessRecord(overrides: Partial<{
  accountGroupMemberships: Array<{
    status: string;
    group: {
      billingStatus: string;
      suspendedAt: Date | null;
    };
  }>;
  billingStatus: string;
  suspendedAt: Date | null;
  threadContainer: unknown;
}> = {}) {
  return {
    accountGroupMemberships: [],
    billingStatus: "active",
    suspendedAt: null,
    threadContainer: null,
    ...overrides,
  };
}

function buildWorkspaceRecord(overrides: Partial<{
  browserVaultReplicaRef: Record<string, unknown> | null;
  checkpointedAt: string | null;
  createdAt: string;
  inboxMediaRetentionWakeAt: string | null;
  nextDefaultProcessingWakeAt: string | null;
  nextDefaultProcessingWakeReason: string | null;
  nextWakeAt: string | null;
  nextWakeReason: string | null;
  redactedStatusJson: Record<string, unknown> | null;
  snapshotRef: Record<string, unknown> | null;
  systemMailboxProgressGeneration: string | null;
  updatedAt: string;
  userId: string;
  version: string;
}> = {}) {
  return {
    browserVaultReplicaRef: null,
    checkpointedAt: FIXED_NOW,
    createdAt: FIXED_NOW,
    inboxMediaRetentionWakeAt: null,
    nextDefaultProcessingWakeAt: null,
    nextDefaultProcessingWakeReason: null,
    nextWakeAt: null,
    nextWakeReason: null,
    redactedStatusJson: {
      conversationImportedSeq: "0",
      systemImportedSeq: "0",
    },
    snapshotRef: {
      hash: "snapshot_hash",
      key: "snapshot/object",
      size: 128,
      updatedAt: FIXED_NOW,
    },
    systemMailboxProgressGeneration: null,
    updatedAt: FIXED_NOW,
    userId: MEMBER_ID,
    version: "4",
    ...overrides,
  };
}
