import { beforeEach, describe, expect, it, vi } from "vitest";

const claimMocks = vi.hoisted(() => ({
  readGameChatAllowanceBeneficiary: vi.fn(),
  assertHostedLinqRouteAuthorityMatchesTarget: vi.fn(),
  assertHostedThreadRouteEgressAuthority: vi.fn(),
  lockHostedMemberRoutingStateTx: vi.fn(),
  lockHostedThreadRouteByThreadIdentityTx: vi.fn(),
  readHostedGroupSponsorshipRefillSettlesAt: vi.fn(),
  readHostedMemberRoutingState: vi.fn(),
  startHostedAiUsageLimitNoticeDispatchTx: vi.fn(),
}));

vi.mock("@/src/lib/hosted-groups/group-sponsorship-authorization", () => ({
  readHostedGroupSponsorshipRefillSettlesAt:
    claimMocks.readHostedGroupSponsorshipRefillSettlesAt,
}));

vi.mock("@/src/lib/hosted-onboarding/member-access", () => ({
  readGameChatAllowanceBeneficiary: claimMocks.readGameChatAllowanceBeneficiary,
}));

vi.mock("@/src/lib/hosted-onboarding/hosted-member-routing-store", () => ({
  lockHostedMemberRoutingStateTx: claimMocks.lockHostedMemberRoutingStateTx,
  readHostedMemberRoutingState: claimMocks.readHostedMemberRoutingState,
}));

vi.mock("@/src/lib/hosted-onboarding/linq-delivery-store", () => ({
  startHostedAiUsageLimitNoticeDispatchTx:
    claimMocks.startHostedAiUsageLimitNoticeDispatchTx,
}));

vi.mock("@/src/lib/hosted-onboarding/linq-egress-engagement", () => ({
  assertHostedLinqRouteAuthorityMatchesTarget:
    claimMocks.assertHostedLinqRouteAuthorityMatchesTarget,
}));

vi.mock("@/src/lib/hosted-routing/thread-route-store", () => ({
  assertHostedThreadRouteEgressAuthority:
    claimMocks.assertHostedThreadRouteEgressAuthority,
  lockHostedThreadRouteByThreadIdentityTx:
    claimMocks.lockHostedThreadRouteByThreadIdentityTx,
}));

import {
  hostedOnboardingError,
} from "@/src/lib/hosted-onboarding/errors";
import {
  startAuthorizedHostedAiUsageLimitNoticeDispatchTx,
} from "@/src/lib/hosted-execution/usage-limit-notice-claim";

const attemptedAt = new Date("2026-07-12T15:00:00.000Z");
const periodStart = new Date("2026-07-01T00:00:00.000Z");
const transaction = {
  $queryRaw: vi.fn(),
  hostedAiUsage: { findFirst: vi.fn() },
};
const prisma = {
  $transaction: vi.fn(async (
    operation: (tx: typeof transaction) => Promise<unknown>,
  ) => await operation(transaction)),
  // The refill hold reads outside the serializable claim.
  hostedAiUsage: { findFirst: vi.fn() },
};

describe("hosted usage-limit notice claim authority", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transaction.hostedAiUsage.findFirst.mockResolvedValue(null);
    prisma.hostedAiUsage.findFirst.mockImplementation(transaction.hostedAiUsage.findFirst);
    claimMocks.readGameChatAllowanceBeneficiary.mockResolvedValue(null);
    claimMocks.readHostedGroupSponsorshipRefillSettlesAt.mockResolvedValue(null);
    claimMocks.lockHostedMemberRoutingStateTx.mockResolvedValue(undefined);
    claimMocks.lockHostedThreadRouteByThreadIdentityTx.mockResolvedValue(undefined);
    claimMocks.assertHostedThreadRouteEgressAuthority.mockResolvedValue({});
    transaction.$queryRaw.mockResolvedValue([{ eligible: true }]);
    claimMocks.startHostedAiUsageLimitNoticeDispatchTx.mockImplementation(
      async (input: {
        assertDispatchAuthority?: (prisma: typeof transaction) => Promise<void>;
        prisma: typeof transaction;
      }) => {
        await input.assertDispatchAuthority?.(input.prisma);
        return {
          idempotencyKey: "usage_notice_claim_1",
          providerIdempotencyKey: "usage_notice_provider_attempt_1",
          status: "claimed",
        };
      },
    );
  });

  it("checks a frozen game budget while keeping the notice in the actual source room", async () => {
    transaction.hostedAiUsage.findFirst.mockResolvedValue({ allowanceBeneficiaryMemberId: "primary_game_room" });
    claimMocks.readGameChatAllowanceBeneficiary.mockResolvedValue("primary_game_room");
    claimMocks.readHostedMemberRoutingState.mockResolvedValue({ linqChatId: "source_room_chat" });
    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt, memberId: "alternate_game_room", noticeDeliveryTarget: {
        channel: "linq", target: "source_room_chat", routeAuthority: null, replyToMessageId: "source_message",
      }, periodStart, prisma: prisma as never, source: "hosted_runtime_ai_usage_limit_notice",
      sourceRef: "stored_game_usage", targetKind: "thread", usageCreditLedgerVersion: 4n,
    })).resolves.toMatchObject({ status: "claimed" });
    // Once for the refill hold, once inside the claim.
    expect(claimMocks.readGameChatAllowanceBeneficiary).toHaveBeenCalledTimes(2);
    expect(claimMocks.readHostedGroupSponsorshipRefillSettlesAt).toHaveBeenCalledWith({
      beneficiaryMemberId: "primary_game_room",
      now: attemptedAt,
      prisma,
    });
    expect(claimMocks.readHostedMemberRoutingState).toHaveBeenCalledWith({ memberId: "alternate_game_room", prisma: transaction });
    expect(transaction.$queryRaw.mock.calls.every(call => call.slice(1).includes("primary_game_room"))).toBe(true);
    expect(claimMocks.startHostedAiUsageLimitNoticeDispatchTx).toHaveBeenCalledWith(expect.objectContaining({
      memberId: "alternate_game_room", linqChatId: "source_room_chat",
    }));
  });

  it("does not interrupt a newly paid room with its previous game allowance's limit", async () => {
    transaction.hostedAiUsage.findFirst.mockResolvedValue({ allowanceBeneficiaryMemberId: "primary_game_room" });
    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt, memberId: "alternate_game_room", noticeDeliveryTarget: {
        channel: "linq", target: "source_room_chat", routeAuthority: null, replyToMessageId: "source_message",
      }, periodStart, prisma: prisma as never, source: "hosted_runtime_ai_usage_limit_notice",
      sourceRef: "stored_game_usage", targetKind: "thread", usageCreditLedgerVersion: 4n,
    })).resolves.toMatchObject({ status: "already_notified" });
    expect(transaction.$queryRaw).not.toHaveBeenCalled();
    expect(claimMocks.readHostedGroupSponsorshipRefillSettlesAt).not.toHaveBeenCalled();
  });

  it("holds a room's pause notice while its automatic refill is still settling", async () => {
    const settlesAt = new Date(attemptedAt.getTime() + 2 * 60_000);
    claimMocks.readHostedGroupSponsorshipRefillSettlesAt.mockResolvedValue(settlesAt);
    transaction.hostedAiUsage.findFirst.mockResolvedValue({ allowanceBeneficiaryMemberId: null });

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt, memberId: "group_room", noticeDeliveryTarget: {
        channel: "linq", target: "group_room_chat", routeAuthority: null, replyToMessageId: "room_message",
      }, periodStart, prisma: prisma as never, source: "hosted_runtime_ai_usage_limit_notice",
      sourceRef: "room_usage", targetKind: "thread", usageCreditLedgerVersion: 4n,
    })).resolves.toEqual({ retryAt: settlesAt, status: "in_flight" });

    expect(claimMocks.readHostedGroupSponsorshipRefillSettlesAt).toHaveBeenCalledWith({
      beneficiaryMemberId: "group_room",
      now: attemptedAt,
      prisma,
    });
    // Nothing is claimed, so the retry after the hold starts clean.
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(claimMocks.startHostedAiUsageLimitNoticeDispatchTx).not.toHaveBeenCalled();
  });

  it("locks and claims an exact personal Linq target in one transaction", async () => {
    claimMocks.readHostedMemberRoutingState.mockResolvedValue({
      linqChatId: "linq_chat_current",
    });

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "linq",
        replyToMessageId: "linq_message_1",
        routeAuthority: null,
        target: "linq_chat_current",
      },
      periodStart,
      prisma: prisma as never,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_1",
      targetKind: "thread",
      usageCreditLedgerVersion: 4n,
    })).resolves.toEqual({
      idempotencyKey: "usage_notice_claim_1",
      providerIdempotencyKey: "usage_notice_provider_attempt_1",
      status: "claimed",
    });

    expect(claimMocks.lockHostedMemberRoutingStateTx).toHaveBeenCalledWith({
      memberId: "member_usage_notice_1",
      prisma: transaction,
    });
    expect(claimMocks.startHostedAiUsageLimitNoticeDispatchTx).toHaveBeenCalledWith({
      assertDispatchAuthority: expect.any(Function),
      attemptedAt,
      linqChatId: "linq_chat_current",
      memberId: "member_usage_notice_1",
      periodStart,
      planResetAt: null,
      prisma: transaction,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_1",
      targetKind: "thread",
      usageCreditLedgerVersion: 4n,
    });
  });

  it("retries one serializable claim conflict before returning the claim", async () => {
    claimMocks.readHostedMemberRoutingState.mockResolvedValue({
      linqChatId: "linq_chat_current",
    });
    transaction.$queryRaw
      .mockRejectedValueOnce({
        code: "P2010",
        meta: {
          driverAdapterError: {
            cause: { originalCode: "40001" },
          },
        },
      })
      .mockResolvedValue([{ eligible: true }]);

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "linq",
        replyToMessageId: "linq_message_1",
        routeAuthority: null,
        target: "linq_chat_current",
      },
      periodStart,
      prisma: prisma as never,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_1",
      targetKind: "thread",
      usageCreditLedgerVersion: 4n,
    })).resolves.toMatchObject({ status: "claimed" });

    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(claimMocks.startHostedAiUsageLimitNoticeDispatchTx).toHaveBeenCalledTimes(2);
  });

  it("stops after one retry when a serializable claim conflict repeats", async () => {
    claimMocks.readHostedMemberRoutingState.mockResolvedValue({
      linqChatId: "linq_chat_current",
    });
    const serializationConflict = { code: "P2034" };
    prisma.$transaction
      .mockImplementationOnce(async (operation) => {
        await operation(transaction);
        throw serializationConflict;
      })
      .mockImplementationOnce(async (operation) => {
        await operation(transaction);
        throw serializationConflict;
      });

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "linq",
        replyToMessageId: "linq_message_1",
        routeAuthority: null,
        target: "linq_chat_current",
      },
      periodStart,
      prisma: prisma as never,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_1",
      targetKind: "thread",
      usageCreditLedgerVersion: 4n,
    })).rejects.toBe(serializationConflict);

    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(claimMocks.startHostedAiUsageLimitNoticeDispatchTx).toHaveBeenCalledTimes(2);
  });

  it("does not retry a non-serialization claim failure", async () => {
    const terminalError = new Error("Synthetic terminal claim failure.");
    transaction.$queryRaw.mockRejectedValueOnce(terminalError);

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "linq",
        replyToMessageId: "linq_message_1",
        routeAuthority: null,
        target: "linq_chat_current",
      },
      periodStart,
      prisma: prisma as never,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_1",
      targetKind: "thread",
      usageCreditLedgerVersion: 4n,
    })).rejects.toBe(terminalError);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("rejects a stale personal Linq target inside the delivery claim transaction", async () => {
    claimMocks.readHostedMemberRoutingState.mockResolvedValue({
      linqChatId: "linq_chat_new",
    });

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "linq",
        replyToMessageId: "linq_message_1",
        routeAuthority: null,
        target: "linq_chat_old",
      },
      periodStart,
      prisma: prisma as never,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_1",
      targetKind: "thread",
      usageCreditLedgerVersion: 4n,
    })).resolves.toEqual({ status: "not_authorized" });

    expect(claimMocks.startHostedAiUsageLimitNoticeDispatchTx).toHaveBeenCalledWith(
      expect.objectContaining({
        assertDispatchAuthority: expect.any(Function),
        linqChatId: "linq_chat_old",
        prisma: transaction,
      }),
    );
  });

  it("rejects a stale Telegram target inside the delivery claim transaction", async () => {
    claimMocks.readHostedMemberRoutingState.mockResolvedValue({
      telegramThreadId: "telegram_thread_new",
    });

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "telegram",
        replyToMessageId: "telegram_message_1",
        target: "telegram_thread_old",
      },
      periodStart,
      prisma: prisma as never,
      source: "hosted_runtime_ai_usage_limit_notice",
      sourceRef: "usage_event_1",
      targetKind: "telegram_thread",
      usageCreditLedgerVersion: 4n,
    })).resolves.toEqual({ status: "not_authorized" });

    expect(claimMocks.startHostedAiUsageLimitNoticeDispatchTx).toHaveBeenCalledWith(
      expect.objectContaining({
        assertDispatchAuthority: expect.any(Function),
        prisma: transaction,
      }),
    );
  });

  it("declines a notice when its allowance period is no longer blocked", async () => {
    claimMocks.readHostedMemberRoutingState.mockResolvedValue({
      linqChatId: "linq_chat_current",
    });
    transaction.$queryRaw
      .mockResolvedValueOnce([{ eligible: true }])
      .mockResolvedValueOnce([]);

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "linq",
        replyToMessageId: "linq_message_1",
        routeAuthority: null,
        target: "linq_chat_current",
      },
      periodStart,
      prisma: prisma as never,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_1",
      targetKind: "thread",
      usageCreditLedgerVersion: 4n,
    })).resolves.toEqual({ status: "already_notified" });

    expect(transaction.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it("rejects a pre-top-up capacity epoch and accepts the re-exhaustion epoch", async () => {
    claimMocks.readHostedMemberRoutingState.mockResolvedValue({
      linqChatId: "linq_chat_current",
    });
    transaction.$queryRaw.mockResolvedValueOnce([]);

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "linq",
        replyToMessageId: "linq_message_old_crossing",
        routeAuthority: null,
        target: "linq_chat_current",
      },
      periodStart,
      prisma: prisma as never,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_before_top_up",
      targetKind: "thread",
      usageCreditLedgerVersion: 4n,
    })).resolves.toEqual({ status: "already_notified" });

    expect(claimMocks.readHostedMemberRoutingState).not.toHaveBeenCalled();

    transaction.$queryRaw.mockResolvedValue([{ eligible: true }]);
    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "linq",
        replyToMessageId: "linq_message_reexhaustion",
        routeAuthority: null,
        target: "linq_chat_current",
      },
      periodStart,
      prisma: prisma as never,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_after_top_up",
      targetKind: "thread",
      usageCreditLedgerVersion: 6n,
    })).resolves.toEqual({
      idempotencyKey: "usage_notice_claim_1",
      providerIdempotencyKey: "usage_notice_provider_attempt_1",
      status: "claimed",
    });
  });

  it("binds notice eligibility and delivery identity to the current plan reset", async () => {
    const planResetAt = new Date("2026-07-12T14:00:00.000Z");
    claimMocks.readHostedMemberRoutingState.mockResolvedValue({
      linqChatId: "linq_chat_current",
    });

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "linq",
        replyToMessageId: "linq_message_after_plan_reset",
        routeAuthority: null,
        target: "linq_chat_current",
      },
      periodStart,
      planResetAt,
      prisma: prisma as never,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_after_plan_reset",
      targetKind: "thread",
      usageCreditLedgerVersion: 4n,
    })).resolves.toMatchObject({
      status: "claimed",
    });

    const eligibilityCall = transaction.$queryRaw.mock.calls.at(-1) ?? [];
    const [statement, ...params] = eligibilityCall;
    expect(Array.isArray(statement) ? statement.join("") : String(statement))
      .toContain('"plan_reset_at" IS NOT DISTINCT FROM');
    expect(params).toContain(planResetAt);
    expect(claimMocks.startHostedAiUsageLimitNoticeDispatchTx).toHaveBeenCalledWith(
      expect.objectContaining({
        periodStart,
        planResetAt,
        usageCreditLedgerVersion: 4n,
      }),
    );
  });

  it("locks and reasserts external Linq authority before declining a stale route", async () => {
    const authority = {
      accountLookupKey: "account_lookup_1",
      channel: "linq" as const,
      containerMemberId: "member_usage_notice_1",
      threadId: "linq_chat_external",
    };
    claimMocks.assertHostedLinqRouteAuthorityMatchesTarget.mockReturnValue(authority);
    claimMocks.assertHostedThreadRouteEgressAuthority.mockRejectedValue(
      hostedOnboardingError({
        code: "HOSTED_THREAD_ROUTE_EGRESS_UNAUTHORIZED",
        httpStatus: 403,
        message: "External thread route egress is no longer authorized.",
        retryable: false,
      }),
    );

    await expect(startAuthorizedHostedAiUsageLimitNoticeDispatchTx({
      attemptedAt,
      memberId: "member_usage_notice_1",
      noticeDeliveryTarget: {
        channel: "linq",
        replyToMessageId: "linq_message_1",
        routeAuthority: authority,
        target: "linq_chat_external",
      },
      periodStart,
      prisma: prisma as never,
      source: "hosted_webhook_side_effect",
      sourceRef: "usage_event_1",
      targetKind: "thread",
      usageCreditLedgerVersion: 4n,
    })).resolves.toEqual({ status: "not_authorized" });

    expect(claimMocks.lockHostedThreadRouteByThreadIdentityTx).toHaveBeenCalledWith({
      authority,
      prisma: transaction,
    });
    expect(claimMocks.startHostedAiUsageLimitNoticeDispatchTx).toHaveBeenCalledWith(
      expect.objectContaining({
        assertDispatchAuthority: expect.any(Function),
        linqChatId: "linq_chat_external",
        prisma: transaction,
      }),
    );
  });
});
