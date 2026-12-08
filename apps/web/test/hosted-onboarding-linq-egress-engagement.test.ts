import * as winAuthority from "@/src/lib/browser-vault/authority";
import { healthWinTextKeys } from "@/src/lib/health-wins/nudge-delivery";
import { readHealthWinIdentities } from "@/src/lib/health-wins/achievement";
import { linqRoster } from "./support/linq-roster";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildHostedExecutionLinqConversationMessageWake, buildHostedExecutionAssistantNotificationRequestedWake, createHostedExecutionPrivateAssistantAskCompletionDeliveryKey, buildHostedMemberChannelWelcomeDeliveryIdentity } from "@murphai/hosted-execution";
import {
  createHostedAssistantConversationIdentifierBlind,
  hashHostedAssistantConversationIdentifier,
} from "@murphai/hosted-execution/assistant-identifiers";

const mocks = vi.hoisted(() => ({
  acquireHostedLinqChatOwnershipLockTx: vi.fn(),
  acquireHostedMemberHomeLinqRouteLockTx: vi.fn(),
  assertHostedAssistantAskCompletionDeliveryAuthorityTx: vi.fn(),
  getPrisma: vi.fn(),
  readGameProposalDeliveryPlayers: vi.fn(),
  gameCurrentOverride: null as null | (() => Promise<boolean>),
  decodeHostedMailboxStoredPayload: vi.fn(),
  decryptHostedLinqLinePhoneNumber: vi.fn(),
  encryptHostedLinqLinePhoneNumber: vi.fn(),
  requireHostedCloudflareCallbackRequest: vi.fn(),
  readHostedMemberIdentityPhoneNumber: vi.fn(),
  readHostedMailboxWakeByItemId: vi.fn(),
  readHostedMailboxWakeByDedupeKey: vi.fn(),
  readHostedMemberRoutingPrivateState: vi.fn(),
  prepareHostedDomainRootForWeb: vi.fn(),
  runWithHostedDomainRootUnwrapCache: vi.fn(),
}));

vi.mock("@/src/lib/game/chat-delivery", () => ({
  readGameProposalDeliveryPlayers: mocks.readGameProposalDeliveryPlayers,
}));
vi.mock("@/src/lib/game/chat-delivery-authority", async importOriginal => {
  const actual = await importOriginal<typeof import("@/src/lib/game/chat-delivery-authority")>();
  return { ...actual, assertGameProposalDeliveryCurrentTx: async (input: Parameters<typeof actual.assertGameProposalDeliveryCurrentTx>[0]) =>
    mocks.gameCurrentOverride ? mocks.gameCurrentOverride() : actual.assertGameProposalDeliveryCurrentTx(input) };
});

vi.mock("@/src/lib/hosted-groups/group-assistant-ask", () => ({
  assertHostedAssistantAskCompletionDeliveryAuthorityTx:
    mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx,
}));

vi.mock("@/src/lib/hosted-routing/linq-chat-ownership-lock", () => ({
  acquireHostedLinqChatOwnershipLockTx:
    mocks.acquireHostedLinqChatOwnershipLockTx,
}));

vi.mock("@/src/lib/hosted-onboarding/hosted-member-routing-store", () => ({
  acquireHostedMemberHomeLinqRouteLockTx:
    mocks.acquireHostedMemberHomeLinqRouteLockTx,
}));

vi.mock("@/src/lib/hosted-execution/cloudflare-callback-auth", () => ({
  requireHostedCloudflareCallbackJsonRequest: async (request: Request, options: { maxBodyBytes: number }) => ({
    userId: await mocks.requireHostedCloudflareCallbackRequest(request, options),
    payload: await request.json(),
  }),
  requireHostedCloudflareCallbackRequest:
    mocks.requireHostedCloudflareCallbackRequest,
}));

vi.mock("@/src/lib/prisma", () => ({
  getPrisma: mocks.getPrisma,
}));

vi.mock("@/src/lib/hosted-mailbox/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/src/lib/hosted-mailbox/store")>(),
  decodeHostedMailboxStoredPayload: mocks.decodeHostedMailboxStoredPayload,
  readHostedMailboxWakeByItemId: mocks.readHostedMailboxWakeByItemId,
  readHostedMailboxWakeByDedupeKey: mocks.readHostedMailboxWakeByDedupeKey,
}));

vi.mock("@/src/lib/hosted-crypto/domain-root-unwrap-cache", () => ({
  runWithHostedDomainRootUnwrapCache:
    mocks.runWithHostedDomainRootUnwrapCache,
}));

vi.mock("@/src/lib/hosted-crypto/domain-root-store", () => ({
  prepareHostedDomainRootForWeb:
    mocks.prepareHostedDomainRootForWeb,
}));

vi.mock("@/src/lib/hosted-onboarding/member-private-codecs", () => ({
  readHostedMemberIdentityPhoneNumber:
    mocks.readHostedMemberIdentityPhoneNumber,
  readHostedMemberRoutingPrivateState:
    mocks.readHostedMemberRoutingPrivateState,
}));

vi.mock("@/src/lib/hosted-onboarding/linq-line-phone-codec", () => ({
  decryptHostedLinqLinePhoneNumber:
    mocks.decryptHostedLinqLinePhoneNumber,
  encryptHostedLinqLinePhoneNumber:
    mocks.encryptHostedLinqLinePhoneNumber,
}));

import * as contactPrivacy from "@/src/lib/hosted-onboarding/contact-privacy";
import {
  createHostedLinqChatLookupKey,
  createHostedPhoneLookupKey,
} from "@/src/lib/hosted-onboarding/contact-privacy";
import {
  assertHostedLinqRecentInboundEngagementForRuntime,
  assertHostedLinqRouteAuthorityMatchesTarget,
} from "@/src/lib/hosted-onboarding/linq-egress-engagement";
import {
  resolveHostedMemberAssistantNotificationRoute,
  resolveHostedMemberMessagingState,
} from "@/src/lib/hosted-onboarding/messaging-state";
import { HOSTED_LINQ_INSTANT_FIRST_TURN_RETRY_REJECTED_FAILURE_CODE } from "@/src/lib/hosted-onboarding/linq-delivery-store";
import {
  createHostedLinqDeliveryIdempotencyLookupKey,
  createHostedLinqDeliverySourceRefLookupKey,
} from "@/src/lib/hosted-onboarding/linq-observability-identifiers";
import {
  buildHostedSourceDeliveryStallNoticeKey,
} from "@/src/lib/device-sync/source-delivery-stall-episode";
import {
  hostedOnboardingError,
  type HostedLinqRouteAuthorityMismatchReason,
} from "@/src/lib/hosted-onboarding/errors";
import { withJsonError } from "@/src/lib/hosted-onboarding/http";
import { POST as postHostedLinqEgressEngagement } from "../app/api/internal/hosted-runtime/linq-egress/engagement/route";

describe("hosted Linq egress authority", () => {
  it.each([256, 257])("bounds private Assistant Ask completion ids: %i", async length => {
    mocks.getPrisma.mockReturnValue(createPrismaStub({ homeChatId: "chat-home" }));
    const response = await postHostedLinqEgressEngagement(routeAuthorityRequest({ authorityCheckOnly: true,
      target: "chat-home", idempotencyKey: "assistant-ask-private:x", answeredMailboxItemIds: ["x".repeat(length)] }));
    if (length === 257) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: "Invalid request." } });
      expect(mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx).not.toHaveBeenCalled();
    } else expect(mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx).toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.gameCurrentOverride = null;
    mocks.readGameProposalDeliveryPlayers.mockReset().mockResolvedValue(undefined);
    mocks.requireHostedCloudflareCallbackRequest.mockResolvedValue("member-1");
    mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx.mockResolvedValue(
      undefined,
    );
    mocks.decodeHostedMailboxStoredPayload.mockResolvedValue(null);
    mocks.readHostedMailboxWakeByItemId.mockResolvedValue(null);
    mocks.readHostedMailboxWakeByDedupeKey.mockResolvedValue(null);
    mocks.prepareHostedDomainRootForWeb.mockResolvedValue(undefined);
    mocks.runWithHostedDomainRootUnwrapCache.mockImplementation(
      async (run: () => Promise<unknown>) => run(),
    );
    mocks.readHostedMemberIdentityPhoneNumber.mockImplementation(
      async (identity: { phoneNumberEncrypted?: string | null }) =>
        decodeTestEncryptedValue(identity.phoneNumberEncrypted),
    );
    mocks.readHostedMemberRoutingPrivateState.mockImplementation(
      async (routing: {
        linqChatIdEncrypted?: string | null;
        linqRecipientPhoneEncrypted?: string | null;
        pendingLinqChatIdEncrypted?: string | null;
        pendingLinqParticipantContactEncrypted?: string | null;
        pendingLinqRecipientPhoneEncrypted?: string | null;
      }) => ({
        linqChatId: decodeTestEncryptedValue(routing.linqChatIdEncrypted),
        linqRecipientPhone:
          decodeTestEncryptedValue(routing.linqRecipientPhoneEncrypted),
        pendingLinqChatId:
          decodeTestEncryptedValue(routing.pendingLinqChatIdEncrypted),
        pendingLinqParticipantContact:
          decodeTestEncryptedValue(
            routing.pendingLinqParticipantContactEncrypted,
          ),
        pendingLinqRecipientPhone:
          decodeTestEncryptedValue(routing.pendingLinqRecipientPhoneEncrypted),
        telegramThreadId: null,
        telegramUserId: null,
      }),
    );
    mocks.decryptHostedLinqLinePhoneNumber.mockImplementation(
      (encrypted: string | null | undefined) =>
        decodeTestEncryptedValue(encrypted),
    );
    mocks.encryptHostedLinqLinePhoneNumber.mockImplementation(
      (phoneNumber: string | null | undefined) =>
        encodeTestEncryptedValue(phoneNumber),
    );
  });

  it.each(["signup-welcome:member-1", "signup-welcome:member-1:linq", buildHostedMemberChannelWelcomeDeliveryIdentity({
    memberId: "member-1", channel: "linq", destinationLookupKey: "synthetic-phone-identity",
  })])("allows explicit signup welcome first contact for the bound runtime user: %s", async (welcomeKey) => {
    const prisma = createPrismaStub({
      identityPhone: "+15550100001",
      homeLinePhone: "+15550100099",
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      fromPhoneNumber: "+15550100099",
      idempotencyKey: welcomeKey,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "+15550100001",
      targetKind: "participant",
    })).resolves.toMatchObject({
      resolvedRoute: {
        target: "+15550100001",
        targetKind: "participant",
        threadIsDirect: true,
      },
    });

    expect(prisma.hostedMemberIdentity.findUnique).toHaveBeenCalledWith({
      select: { phoneLookupKey: true },
      where: { memberId: "member-1" },
    });
    expect(prisma.hostedMemberRouting.findUnique).toHaveBeenCalledWith({
      select: { linqRecipientPhoneLookupKey: true },
      where: { memberId: "member-1" },
    });
    expect(prisma.hostedThreadRoute.findMany).not.toHaveBeenCalled();
  });

  it.each(["signup-welcome:member-2", buildHostedMemberChannelWelcomeDeliveryIdentity({
    memberId: "member-2", channel: "linq", destinationLookupKey: "synthetic-phone-identity",
  })])("rejects first contact without signup-welcome authority: %s", async (welcomeKey) => {
    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      fromPhoneNumber: "+15550100099",
      idempotencyKey: welcomeKey,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(createPrismaStub({
        identityPhone: "+15550100001",
        homeLinePhone: "+15550100099",
      })),
      target: "+15550100001",
      targetKind: "participant",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_PARTICIPANT_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });
  });

  it("rejects a destination welcome sent from a different assigned line", async () => {
    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false, fromPhoneNumber: "+15550100098", memberId: "member-1",
      idempotencyKey: buildHostedMemberChannelWelcomeDeliveryIdentity({
        memberId: "member-1", channel: "linq", destinationLookupKey: "synthetic-phone-identity",
      }),
      prisma: asRuntimeEngagementPrisma(createPrismaStub({
        identityPhone: "+15550100001", homeLinePhone: "+15550100099",
      })),
      target: "+15550100001", targetKind: "participant",
    })).rejects.toMatchObject({ code: "HOSTED_LINQ_PARTICIPANT_AUTHORITY_MISMATCH", httpStatus: 403 });
  });

  it("rejects participant sends without signup-welcome idempotency even when identity and source line match", async () => {
    const prisma = createPrismaStub({
      identityPhone: "+15550100001",
      homeLinePhone: "+15550100099",
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      fromPhoneNumber: "+15550100099",
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "+15550100001",
      targetKind: "participant",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_PARTICIPANT_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      fromPhoneNumber: "+15550100100",
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "+15550100001",
      targetKind: "participant",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_PARTICIPANT_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      fromPhoneNumber: "+15550100099",
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "+15550100002",
      targetKind: "participant",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_PARTICIPANT_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });
  });

  it("allows thread sends only when the target matches home or pending Linq routing", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-home",
      pendingChatId: "chat-pending",
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-home",
      targetKind: "thread",
    })).resolves.toMatchObject({
      resolvedRoute: {
        directRecipientPhoneNumber: "+15550100001",
        target: "chat-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-pending",
      targetKind: "thread",
    })).resolves.toMatchObject({
      resolvedRoute: {
        directRecipientPhoneNumber: "+15550100001",
        target: "chat-pending",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-other",
      targetKind: "thread",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });
  });

  it.each([
    ["durable_thread_container_mismatch", { threadRouteContainerMemberId: "member-other" }, "chat-home"],
    ["requested_target_missing", { threadRouteContainerMemberId: "member-1" }, null],
    ["member_routing_missing", {}, "chat-home"],
    ["target_not_owned", {}, "chat-other"],
    ["route_projection_chat_missing", {}, "chat-home"],
    ["pending_recipient_invalid", {
      pendingChatId: "chat-pending", pendingParticipantContact: "+15550100999",
      pendingParticipantContactLookupKey: createRequiredPhoneLookupKey("+15550100001"),
    }, "chat-pending"],
    ["member_identity_missing", {}, "chat-home"],
    ["member_recipient_invalid", {
      homeParticipantContactLookupKey: createRequiredPhoneLookupKey("+15550100999"),
    }, "chat-home"],
  ] as const)("privately classifies %s through actual route authority before provider entry", async (reason, options, target) => {
    const prisma = createPrismaStub({ homeChatId: "chat-home", homeLinePhone: "+15550100099", ...options });
    if (reason === "member_routing_missing") prisma.hostedMemberRouting.findUnique.mockResolvedValue(null);
    if (reason === "member_identity_missing") prisma.hostedMemberIdentity.findUnique.mockResolvedValue(null);
    if (reason === "route_projection_chat_missing") {
      const routing = await prisma.hostedMemberRouting.findUnique();
      prisma.hostedMemberRouting.findUnique.mockResolvedValue({ ...routing, linqChatIdEncrypted: null }).mockClear();
    }
    mocks.getPrisma.mockReturnValue(prisma);
    captureRouteAuthorityLogs();

    const response = await postHostedLinqEgressEngagement(routeAuthorityRequest({ target }));
    await expectRouteAuthorityMismatchResponse(response, reason, prisma);
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    if (reason === "requested_target_missing") {
      // Empty identity lookup returns null before querying a durable route;
      // the later durable_target_missing defense is unreachable here.
      expect(prisma.hostedThreadRoute.findMany).not.toHaveBeenCalled();
      expect(prisma.hostedMemberRouting.findUnique).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["current", { homeChatId: "chat-home" }, "chat-home", true],
    ["pending", { pendingChatId: "chat-pending" }, "chat-pending", true],
    ["owned thread", { threadRouteContainerMemberId: "member-1" }, "chat-group", false],
  ] as const)("preserves accepted %s routing without diagnostic output", async (_label, options, target, threadIsDirect) => {
    const prisma = createPrismaStub(options);
    mocks.getPrisma.mockReturnValue(prisma);
    captureRouteAuthorityLogs();
    const response = await postHostedLinqEgressEngagement(routeAuthorityRequest({ target }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true, providerDispatchClaimed: true,
      resolvedRoute: { target, targetKind: "thread", threadIsDirect },
    });
    expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("keeps a stalled typing read outside both delivery locks and first-turn repair", async () => {
    stubTypingCoverageEnv("on");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const prisma = createPrismaStub({ homeChatId: "chat-home" });
    mockPersistedLinqInbound({ prisma, chatId: "chat-home", dedupeKey: "event-later",
      mailboxItemId: "mailbox-later", messageId: "message-later",
      occurredAt: new Date().toISOString(), threadIsDirect: true });
    const stale = { id: "stale-first-turn", status: "pending", attemptedAt: new Date(0),
      nextAttemptAt: new Date(0), attemptCount: 0 };
    prisma.hostedLinqDelivery.findFirst.mockImplementation(async () => stale);
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    let reading = false;
    prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray | string) => {
      const sql = typeof strings === "string" ? strings : strings.join("?");
      if (sql.includes("hosted_linq_ack_reaction")) {
        reading = true;
        await wait;
        return [{ covered: true }];
      }
      return [];
    });
    mocks.getPrisma.mockReturnValue(prisma);
    const coverage = postHostedLinqEgressEngagement(routeAuthorityRequest({ target: "chat-home",
      authorityCheckOnly: true, deliveryPurpose: "typing", replyToMessageId: "message-later" }));
    await vi.waitFor(() => expect(reading).toBe(true));
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(mocks.acquireHostedLinqChatOwnershipLockTx).not.toHaveBeenCalled();
    expect(mocks.acquireHostedMemberHomeLinqRouteLockTx).not.toHaveBeenCalled();
    expect(prisma.hostedLinqDelivery.findFirst).not.toHaveBeenCalled();
    expect(prisma.hostedLinqDelivery.updateMany).not.toHaveBeenCalled();
    // Ordinary final dispatch can complete while the advisory query is stalled.
    mocks.decodeHostedMailboxStoredPayload.mockResolvedValue(null);
    prisma.hostedLinqDelivery.findFirst.mockResolvedValue(null);
    const sent = await postHostedLinqEgressEngagement(routeAuthorityRequest({ target: "chat-home" }));
    expect(sent.status).toBe(200);
    expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
    finish();
    const response = await coverage;
    expect(await response.json()).toEqual({ ok: true, ackCovered: true });
    expect(stale).toEqual({ id: "stale-first-turn", status: "pending", attemptedAt: new Date(0),
      nextAttemptAt: new Date(0), attemptCount: 0 });
  });

  it.each([
    ["disabled", "chat-home", "thread", false, false, "off"],
    ["foreign", "chat-foreign", "thread", false, false, "on"],
    ["group", "chat-group", "thread", true, false, "on"],
    ["participant", "chat-home", "participant", false, false, "on"],
    ["inactive", "chat-home", "thread", false, true, "on"],
  ] as const)("returns no typing coverage for %s", async (_label, target, targetKind, group, inactive, flag) => {
    stubTypingCoverageEnv(flag);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const prisma = createPrismaStub({ homeChatId: "chat-home", activeMemberAccess: !inactive,
      ...(group ? { threadRouteContainerMemberId: "member-1" } : {}) });
    mocks.getPrisma.mockReturnValue(prisma);
    captureRouteAuthorityLogs();
    const response = await postHostedLinqEgressEngagement(routeAuthorityRequest({ target, targetKind,
      authorityCheckOnly: true, deliveryPurpose: "typing" }));
    expect((await response.json()).ackCovered).not.toBe(true);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ["Murph's reaction check on a tapped message", { authorityCheckOnly: true, deliveryPurpose: "reaction", replyToMessageId: "msg-1" }, "chat-home", {}, "⏰"],
    ["reaction check on an untapped message", { authorityCheckOnly: true, deliveryPurpose: "reaction", replyToMessageId: "msg-2" }, "chat-home", {}, null],
    ["reaction check without a message", { authorityCheckOnly: true, deliveryPurpose: "reaction" }, "chat-home", {}, undefined],
    ["reaction check on a group thread", { authorityCheckOnly: true, deliveryPurpose: "reaction", replyToMessageId: "msg-1" }, "chat-group", { threadRouteContainerMemberId: "member-1" }, undefined],
    ["progress check", { authorityCheckOnly: true, deliveryPurpose: "progress_update", replyToMessageId: "msg-1" }, "chat-home", {}, undefined],
    ["ordinary provider entry", { replyToMessageId: "msg-1" }, "chat-home", {}, undefined],
  ] as const)("reports Web's tapback only for %s", async (_label, body, target, routeOptions, stored) => {
    const prisma = createPrismaStub({ homeChatId: "chat-home", ...routeOptions });
    const ackQueries: string[] = [];
    prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray | string) => {
      const sql = typeof strings === "string" ? strings : strings.join("?");
      if (sql.includes("hosted_linq_ack_reaction")) {
        ackQueries.push(sql);
        return stored ? [{ reaction: stored }] : [];
      }
      return [];
    });
    mocks.getPrisma.mockReturnValue(prisma);
    captureRouteAuthorityLogs();

    const response = await postHostedLinqEgressEngagement(routeAuthorityRequest({ target, ...body }));

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json).toMatchObject({ ok: true, resolvedRoute: { target } });
    expect(json.ackReaction).toBe(stored ?? undefined);
    expect(ackQueries).toHaveLength(stored === undefined ? 0 : 1);
    expect(ackQueries.every((sql) => sql.includes("reacted_at IS NOT NULL"))).toBe(true);
    if ("authorityCheckOnly" in body) {
      // Read-only: the check never opens a provider dispatch fence.
      expect(json.providerDispatchClaimed).toBeUndefined();
      expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["covered progress entry", { deliveryPurpose: "progress_update" }, true, true],
    ["uncovered progress entry", { deliveryPurpose: "progress_update" }, false, false],
    ["ordinary provider entry", {}, true, false],
    ["progress authority-only check", { authorityCheckOnly: true, deliveryPurpose: "progress_update" }, true, false],
  ] as const)("answers the tapback burst question only for a %s", async (_label, body, covered, suppressed) => {
    const prisma = createPrismaStub({ homeChatId: "chat-home" });
    const ackQueries: string[] = [];
    prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray | string) => {
      const sql = typeof strings === "string" ? strings : strings.join("?");
      if (sql.includes("hosted_linq_ack_reaction")) {
        ackQueries.push(sql);
        return [{ covered }];
      }
      return [];
    });
    mocks.getPrisma.mockReturnValue(prisma);
    captureRouteAuthorityLogs();

    const response = await postHostedLinqEgressEngagement(routeAuthorityRequest({ target: "chat-home", ...body }));

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json).toMatchObject({ ok: true, resolvedRoute: { target: "chat-home", threadIsDirect: true } });
    expect(json.progressUpdateSuppressed).toBe(suppressed ? true : undefined);
    expect(ackQueries).toHaveLength(
      !("authorityCheckOnly" in body) && "deliveryPurpose" in body ? 1 : 0,
    );
    const dispatches = !suppressed && !("authorityCheckOnly" in body);
    expect(json.providerDispatchClaimed).toBe(dispatches ? true : undefined);
    expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledTimes(dispatches ? 1 : 0);
  });

  it.each([
    ["current", "route_projection_chat_missing", null, false, null],
    ["pending", "route_projection_chat_missing", null, false, null],
    ["current", "route_projection_chat_missing", " \t ", false, "+15550100999"],
    ["pending", "route_projection_chat_missing", " \t ", false, "+15550100999"],
    ["current", "route_projection_chat_lookup_key_mismatch", "chat-other", false, null],
    ["pending", "route_projection_chat_lookup_key_mismatch", "chat-other", false, null],
    ["current", "route_projection_chat_lookup_key_mismatch", "chat-other", false, "+15550100999"],
    ["pending", "route_projection_chat_lookup_key_mismatch", "chat-other", false, "+15550100999"],
    ["current", "route_projection_sender_phone_missing_or_invalid", "chat-projection", false, null],
    ["pending", "route_projection_sender_phone_missing_or_invalid", "chat-projection", false, null],
    ["current", "route_projection_sender_phone_missing_or_invalid", "chat-projection", false, "not-a-phone"],
    ["pending", "route_projection_sender_phone_missing_or_invalid", "chat-projection", false, "not-a-phone"],
    ["current", "route_projection_sender_lookup_key_mismatch", "chat-projection", false, "+15550100999"],
    ["pending", "route_projection_sender_lookup_key_mismatch", "chat-projection", false, "+15550100999"],
    // Only current-route preflight fallback can reach a missing chat blind.
    ["current", "route_projection_chat_missing", null, true, null],
    ["current", "route_projection_chat_lookup_key_missing", "chat-projection", true, null],
    ["current", "route_projection_chat_lookup_key_missing", "chat-other", true, "+15550100999"],
  ] as const)("distinguishes %s %s without changing authority %#", async (
    routeKind, reason, chat, missingChatKey, sender,
  ) => {
    const target = "chat-projection";
    const prisma = createPrismaStub(routeKind === "current"
      ? { homeChatId: target, homeLinePhone: "+15550100099" }
      : { pendingChatId: target, pendingLinePhone: "+15550100099" });
    const routing = await prisma.hostedMemberRouting.findUnique();
    const prefix = routeKind === "current" ? "linq" : "pendingLinq";
    prisma.hostedMemberRouting.findUnique.mockResolvedValue({
      ...routing,
      [`${prefix}ChatIdEncrypted`]: encodeTestEncryptedValue(chat),
      [`${prefix}RecipientPhoneEncrypted`]: encodeTestEncryptedValue(sender),
      ...(missingChatKey ? { [`${prefix}ChatLookupKey`]: null } : {}),
    }).mockClear();
    const chatKeys = vi.spyOn(contactPrivacy, "createHostedLinqChatLookupKeyReadCandidates");
    const phoneKeys = vi.spyOn(contactPrivacy, "createHostedPhoneLookupKeyReadCandidates");
    onTestFinished(() => { chatKeys.mockRestore(); phoneKeys.mockRestore(); });
    mocks.getPrisma.mockReturnValue(prisma);
    captureRouteAuthorityLogs();

    const response = await postHostedLinqEgressEngagement(routeAuthorityRequest({
      authorityCheckOnly: missingChatKey,
      homeRouteFallbackAllowed: missingChatKey,
      target,
    }));

    await expectRouteAuthorityMismatchResponse(response, reason, prisma);
    if (!missingChatKey) expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(prisma.hostedMemberRouting.findUnique).toHaveBeenCalledOnce();
    expect(mocks.readHostedMemberRoutingPrivateState).toHaveBeenCalledOnce();
    expect(prisma.hostedMemberIdentity.findUnique).not.toHaveBeenCalled();
    expect(mocks.readHostedMemberIdentityPhoneNumber).not.toHaveBeenCalled();
    expect(prisma.hostedMailboxItem.findMany).not.toHaveBeenCalled();
    expect(prisma.hostedMailboxPayload.findMany).not.toHaveBeenCalled();

    // Ignore earlier ownership/hint lookups; these are the real, call-through
    // lookup operations after the single private-state read, in order.
    const privateReadOrder = mocks.readHostedMemberRoutingPrivateState.mock.invocationCallOrder[0]
      ?? Number.POSITIVE_INFINITY;
    const projectionLookups = ([ ["chat", chatKeys], ["phone", phoneKeys] ] as const)
      .flatMap(([kind, spy]) => spy.mock.calls.map(([value], index) => ({
        call: [kind, value], order: spy.mock.invocationCallOrder[index] ?? 0,
      })))
      .filter(({ order }) => order > privateReadOrder)
      .sort((left, right) => left.order - right.order)
      .map(({ call }) => call);
    expect(projectionLookups).toEqual(missingChatKey || !chat?.trim()
      ? []
      : reason === "route_projection_sender_lookup_key_mismatch"
        ? [["chat", chat], ["phone", sender]]
        : [["chat", chat]]);
  });

  it("rejects a pending target without its chat blind before private projection", async () => {
    const prisma = createPrismaStub({
      pendingChatId: "chat-pending", pendingLinePhone: "+15550100099",
    });
    const routing = await prisma.hostedMemberRouting.findUnique();
    prisma.hostedMemberRouting.findUnique.mockResolvedValue({
      ...routing, pendingLinqChatLookupKey: null,
    }).mockClear();
    mocks.getPrisma.mockReturnValue(prisma);
    captureRouteAuthorityLogs();

    const response = await postHostedLinqEgressEngagement(routeAuthorityRequest({ target: "chat-pending" }));

    await expectRouteAuthorityMismatchResponse(response, "target_not_owned", prisma);
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(prisma.hostedMemberRouting.findUnique).toHaveBeenCalledOnce();
    expect(mocks.readHostedMemberRoutingPrivateState).not.toHaveBeenCalled();
  });

  it.each(([
    "current", "pending",
  ] as const).flatMap((routeKind) => [false, true].map((hinted) => ({ routeKind, hinted }))))(
    "preserves the exact $routeKind preflight response with hinted=$hinted and no diagnostics",
    async ({ routeKind, hinted }) => {
      const target = "chat-accepted";
      const memberPhone = "+15550100001";
      const linePhone = "+15550100099";
      const prisma = createPrismaStub(routeKind === "current"
        ? { homeChatId: target, homeLinePhone: linePhone }
        : { pendingChatId: target, pendingLinePhone: linePhone });
      const notificationRoute = resolveHostedMemberAssistantNotificationRoute({
        linqChatId: target,
        linqContactLookupKey: createRequiredPhoneLookupKey(memberPhone),
        memberId: "member-1",
        messaging: resolveHostedMemberMessagingState({
          identity: null, routing: { linqChatId: target },
        }),
      });
      if (!notificationRoute?.threadId) throw new Error("Expected a direct conversation locator.");
      const resolvedRoute = {
        conversationThreadId: notificationRoute.threadId,
        directRecipientPhoneNumber: memberPhone,
        fromPhoneNumber: linePhone,
        target, targetKind: "thread", threadIsDirect: true,
      };
      mocks.getPrisma.mockReturnValue(prisma);
      captureRouteAuthorityLogs();

      const response = await postHostedLinqEgressEngagement(routeAuthorityRequest({
        authorityCheckOnly: true, target,
        ...(hinted ? { expectedResolvedRoute: resolvedRoute } : {}),
      }));

      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({ ok: true, resolvedRoute });
      expect(mocks.readHostedMemberRoutingPrivateState).toHaveBeenCalledTimes(hinted ? 0 : 1);
      expect(mocks.readHostedMemberIdentityPhoneNumber)
        .toHaveBeenCalledTimes(!hinted && routeKind === "current" ? 1 : 0);
      for (const write of [
        prisma.hostedLinqDelivery.create, prisma.hostedLinqDelivery.createMany,
        prisma.hostedLinqDelivery.updateMany, prisma.hostedLinqLine.update,
        prisma.hostedLinqLine.upsert, prisma.$executeRaw,
      ]) expect(write).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
      expect(console.error).not.toHaveBeenCalled();
    },
  );

  it.each(([
    "current", "pending",
  ] as const).flatMap((routeKind) => ([
    [null, null], ["not-a-phone", null], ["+15550100999", "+15550100999"],
  ] as const).map(([sender, normalizedSender]) => ({ routeKind, sender, normalizedSender }))))(
    "keeps sender lookup validation gated by the persisted line blind for $routeKind %#",
    async ({ routeKind, sender, normalizedSender }) => {
      const target = "chat-no-line-blind";
      const prisma = createPrismaStub(routeKind === "current"
        ? { homeChatId: target }
        : { pendingChatId: target });
      const routing = await prisma.hostedMemberRouting.findUnique();
      const prefix = routeKind === "current" ? "linq" : "pendingLinq";
      prisma.hostedMemberRouting.findUnique.mockResolvedValue({
        ...routing, [`${prefix}RecipientPhoneEncrypted`]: encodeTestEncryptedValue(sender),
      }).mockClear();
      const phoneKeys = vi.spyOn(contactPrivacy, "createHostedPhoneLookupKeyReadCandidates");
      onTestFinished(() => phoneKeys.mockRestore());
      captureRouteAuthorityLogs();

      const result = await assertHostedLinqRecentInboundEngagementForRuntime({
        authorityCheckOnly: false, memberId: "member-1",
        prisma: asRuntimeEngagementPrisma(prisma), target, targetKind: "thread",
      });

      expect(result).not.toHaveProperty("linePhoneNumberLookupKey");
      expect(result.resolvedRoute).toMatchObject({
        directRecipientPhoneNumber: "+15550100001", fromPhoneNumber: normalizedSender,
        target, targetKind: "thread", threadIsDirect: true,
      });
      expect(mocks.readHostedMemberRoutingPrivateState).toHaveBeenCalledOnce();
      const privateReadOrder = mocks.readHostedMemberRoutingPrivateState.mock.invocationCallOrder[0]
        ?? Number.POSITIVE_INFINITY;
      // Only the participant phone is checked, never a sender without a blind.
      expect(phoneKeys.mock.calls.filter((_, index) =>
        (phoneKeys.mock.invocationCallOrder[index] ?? 0) > privateReadOrder,
      )).toEqual([["+15550100001"]]);
      expect(console.warn).not.toHaveBeenCalled();
      expect(console.error).not.toHaveBeenCalled();
    },
  );

  it("keeps the separate thread-authority assertion unclassified with its original message", async () => {
    captureRouteAuthorityLogs();
    const route = withJsonError<[Request]>(async () => {
      assertHostedLinqRouteAuthorityMatchesTarget({
        chatId: "chat-other", memberId: "member-1",
        routeAuthority: { channel: "linq", containerMemberId: "member-1", threadId: "chat-owned" },
      });
      return new Response();
    });
    const response = await route(routeAuthorityRequest({ target: "chat-other" }));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: {
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      message: "Linq egress route authority does not match the requested thread.", retryable: false,
    } });
    expect(console.warn).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith("Hosted onboarding route failed.", expect.not.objectContaining({
      linqRouteAuthorityMismatchReason: expect.anything(),
    }));
    expect(console.error).not.toHaveBeenCalled();
  });

  it("uses a container's durable route for replies and current-home-fallback preflights", async () => {
    const prisma = createPrismaStub({
      threadRouteContainerMemberId: "container-1",
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      memberId: "container-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-authorized",
      targetKind: "thread",
    })).resolves.toMatchObject({
      resolvedRoute: {
        directRecipientPhoneNumber: null,
        target: "chat-authorized",
        targetKind: "thread",
        threadIsDirect: false,
      },
    });

    expect(prisma.hostedThreadRoute.findMany).toHaveBeenCalled();
    expect(prisma.hostedMemberRouting.findUnique).not.toHaveBeenCalled();
    expect(prisma.hostedMember.findUnique).toHaveBeenCalled();

    // A scheduled occurrence whose route never recorded threadIsDirect asks for
    // the home-route fallback. The container owns no home route, so its own
    // durable thread stays the answer instead of a mismatch.
    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: true,
      homeRouteFallbackAllowed: true,
      memberId: "container-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-authorized",
      targetKind: "thread",
    })).resolves.toMatchObject({
      resolvedRoute: {
        directRecipientPhoneNumber: null,
        target: "chat-authorized",
        targetKind: "thread",
        threadIsDirect: false,
      },
    });

    expect(prisma.hostedMemberRouting.findUnique).not.toHaveBeenCalled();

    const foreignRoutePrisma = createPrismaStub({
      threadRouteContainerMemberId: "container-2",
    });
    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(foreignRoutePrisma),
      target: "chat-authorized",
      targetKind: "thread",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });
    expect(foreignRoutePrisma.hostedMemberRouting.findUnique).not.toHaveBeenCalled();

    const memberHomeRoutePrisma = createPrismaStub({
      homeChatId: "chat-home",
      threadRouteContainerMemberId: "container-2",
    });
    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: true,
      homeRouteFallbackAllowed: true,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(memberHomeRoutePrisma),
      target: "chat-authorized",
      targetKind: "thread",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });
    expect(memberHomeRoutePrisma.hostedMemberRouting.findUnique).not.toHaveBeenCalled();
  });

  it("rejects non-participant sends before route resolution when member access is inactive", async () => {
    const prisma = createPrismaStub({
      activeMemberAccess: false,
      threadRouteContainerMemberId: "member-1",
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-authorized",
      targetKind: "thread",
    })).rejects.toMatchObject({
      code: "HOSTED_THREAD_ROUTE_EGRESS_UNAUTHORIZED",
      httpStatus: 403,
    });

    expect(prisma.hostedThreadRoute.findMany).not.toHaveBeenCalled();
    expect(prisma.hostedMemberRouting.findUnique).not.toHaveBeenCalled();
    expect(prisma.hostedMember.findUnique).toHaveBeenCalled();
  });

  it("uses the live home route without a runner authority hint", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-home",
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-home",
      targetKind: "thread",
    })).resolves.toMatchObject({
      resolvedRoute: {
        directRecipientPhoneNumber: "+15550100001",
        target: "chat-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });

    expect(prisma.hostedThreadRoute.findMany).toHaveBeenCalled();
    expect(prisma.hostedMemberRouting.findUnique).toHaveBeenCalled();
  });

  it("revalidates an exact direct route from blind indexes without decrypting private routing", async () => {
    const homeLinePhone = "+15550100099";
    const memberPhone = "+15550100001";
    const memberPhoneLookupKey = createRequiredPhoneLookupKey(memberPhone);
    if (!memberPhoneLookupKey) {
      throw new Error("Expected a member phone lookup key.");
    }
    const expectedRoute = resolveHostedMemberAssistantNotificationRoute({
      linqChatId: "chat-home",
      memberId: "member-1",
      messaging: resolveHostedMemberMessagingState({
        identity: { phoneLookupKey: memberPhoneLookupKey },
        routing: { linqChatId: "chat-home" },
      }),
    });
    if (!expectedRoute?.threadId) {
      throw new Error("Expected a canonical direct conversation locator.");
    }
    const prisma = createPrismaStub({
      homeChatId: "chat-home",
      homeLinePhone,
      identityPhone: memberPhone,
    });
    const resolvedRoute = {
      conversationThreadId: expectedRoute.threadId,
      directRecipientPhoneNumber: memberPhone,
      fromPhoneNumber: homeLinePhone,
      target: "chat-home",
      targetKind: "thread" as const,
      threadIsDirect: true,
    };

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      directRecipientPhoneNumber: memberPhone,
      expectedResolvedRoute: resolvedRoute,
      fromPhoneNumber: homeLinePhone,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-home",
      targetKind: "thread",
    })).resolves.toEqual({
      linePhoneNumberLookupKey: createRequiredPhoneLookupKey(homeLinePhone),
      resolvedRoute,
    });

    expect(mocks.readHostedMemberRoutingPrivateState).not.toHaveBeenCalled();
    expect(mocks.readHostedMemberIdentityPhoneNumber).not.toHaveBeenCalled();
  });

  it("returns a current home-route override for stale bare Linq home targets", async () => {
    const homeLinePhone = "+15550100099";
    const memberPhone = "+15550100001";
    const memberPhoneLookupKey = createRequiredPhoneLookupKey(memberPhone);
    if (!memberPhoneLookupKey) {
      throw new Error("Expected a member phone lookup key.");
    }
    const expectedRoute = resolveHostedMemberAssistantNotificationRoute({
      linqChatId: "chat-current-home",
      memberId: "member-1",
      messaging: resolveHostedMemberMessagingState({
        identity: { phoneLookupKey: memberPhoneLookupKey },
        routing: { linqChatId: "chat-current-home" },
      }),
    });
    if (!expectedRoute?.threadId) {
      throw new Error("Expected a canonical direct conversation locator.");
    }
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
      homeLinePhone,
      identityPhone: memberPhone,
    });
    mocks.readHostedMemberRoutingPrivateState.mockResolvedValueOnce({
      linqChatId: "chat-current-home",
      linqRecipientPhone: homeLinePhone,
      pendingLinqChatId: null,
      pendingLinqParticipantContact: null,
      pendingLinqRecipientPhone: null,
      telegramThreadId: null,
      telegramUserId: null,
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: true,
      homeRouteFallbackAllowed: true,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-stale-home",
      targetKind: "explicit",
    })).resolves.toEqual({
      linePhoneNumberLookupKey:
        createRequiredPhoneLookupKey(homeLinePhone),
      resolvedRoute: {
        conversationThreadId: expectedRoute.threadId,
        directRecipientPhoneNumber: memberPhone,
        fromPhoneNumber: homeLinePhone,
        target: "chat-current-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });

    expect(mocks.readHostedMemberRoutingPrivateState).toHaveBeenCalledTimes(1);
    expect(prisma.hostedMemberIdentity.findUnique).toHaveBeenCalledOnce();
  });

  it.each([
    {
      identityPhone: undefined,
      label: "email-only",
    },
    {
      identityPhone: "+15550100001",
      label: "dual-identity",
    },
  ])("uses the canonical email participant for a $label home route", async ({
    identityPhone,
  }) => {
    const contactLookupKey = "hbidx:email:v1:current-home";
    const identifierBlind = createHostedAssistantConversationIdentifierBlind({
      secret: contactLookupKey,
      userId: "member-1",
    });
    const expectedConversationThreadId =
      hashHostedAssistantConversationIdentifier(
        identifierBlind,
        "chat-current-email-home",
      );
    const prisma = createPrismaStub({
      homeChatId: "chat-current-email-home",
      homeParticipantContactKind: "email",
      homeParticipantContactLookupKey: contactLookupKey,
      ...(identityPhone ? { identityPhone } : {}),
    });
    mocks.readHostedMemberRoutingPrivateState.mockResolvedValueOnce({
      linqChatId: "chat-current-email-home",
      linqRecipientPhone: null,
      pendingLinqChatId: null,
      pendingLinqParticipantContact: null,
      pendingLinqRecipientPhone: null,
      telegramThreadId: null,
      telegramUserId: null,
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: true,
      homeRouteFallbackAllowed: true,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-stale-home",
      targetKind: "explicit",
    })).resolves.toEqual({
      resolvedRoute: {
        conversationThreadId: expectedConversationThreadId,
        directRecipientPhoneNumber: null,
        fromPhoneNumber: null,
        target: "chat-current-email-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });

    expect(prisma.hostedMemberIdentity.findUnique).not.toHaveBeenCalled();
  });

  it("does not retarget a stale bare Linq target at provider entry", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      homeRouteFallbackAllowed: true,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-stale-non-home",
      targetKind: "thread",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });

    expect(mocks.readHostedMemberRoutingPrivateState).not.toHaveBeenCalled();
  });

  it("does not replace a fixed referral source with the current Linq home route", async () => {
    const prisma = createPrismaStub({
      homeChatId: "linq_current_home_b",
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      homeRouteFallbackAllowed: false,
      idempotencyKey: "usage-referral-reward:referral_1",
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "linq_source_chat_a",
      targetKind: "explicit",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
      retryable: false,
    });

    expect(mocks.readHostedMemberRoutingPrivateState).not.toHaveBeenCalled();
  });

  it("keeps stale reply targets strict instead of returning a home-route override", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      replyToMessageId: "linq-message-reply",
      target: "chat-stale-home",
      targetKind: "thread",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });

    expect(mocks.readHostedMemberRoutingPrivateState).not.toHaveBeenCalled();
  });

  it("allows an exact answered direct inbound after its home chat binding changes", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });
    mockPersistedLinqInbound({
      chatId: "chat-inbound",
      dedupeKey: "linq-event-current",
      mailboxItemId: "mailbox-current",
      messageId: "linq-message-current",
      occurredAt: "2026-07-14T00:02:47.000Z",
      prisma,
      threadIsDirect: true,
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      answeredMailboxItemIds: ["mailbox-current"],
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      replyToMessageId: "linq-message-current",
      target: "chat-inbound",
      targetKind: "thread",
    })).resolves.toMatchObject({
      resolvedRoute: {
        directRecipientPhoneNumber: "+15550100001",
        fromPhoneNumber: "+15550002",
        target: "chat-inbound",
        targetKind: "thread",
        threadIsDirect: true,
      },
      sourceEventId: "linq-event-current",
    });

    expect(prisma.hostedMemberRouting.findUnique).not.toHaveBeenCalled();
    expect(mocks.decodeHostedMailboxStoredPayload).toHaveBeenCalledWith({
      dedupeKey: "linq-event-current",
      kind: "conversation.message",
      lane: "conversation",
      laneSeq: "1",
      mailboxItemId: "mailbox-current",
      occurredAt: "2026-07-14T00:02:47.000Z",
      payloadCiphertext: null,
      payloadInlineCiphertext: "encrypted-mailbox-payload",
      payloadSchema: "murph.hosted-mailbox-item-payload.v1",
      prisma: asRuntimeEngagementPrisma(prisma),
      userId: "member-1",
    });
    expect(prisma.hostedMailboxPayload.findMany).not.toHaveBeenCalled();
  });

  it("allows retry authority from persisted answered mailbox ids without current inbound context", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });
    mockPersistedLinqInbound({
      chatId: "chat-inbound",
      dedupeKey: "linq-event-retry",
      mailboxItemId: "mailbox-retry",
      messageId: "linq-message-retry",
      occurredAt: "2026-07-14T00:04:47.000Z",
      prisma,
      threadIsDirect: true,
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          answeredMailboxItemIds: ["mailbox-retry"],
          authorityCheckOnly: true,
          replyToMessageId: "linq-message-retry",
          target: "chat-inbound",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      resolvedRoute: {
        directRecipientPhoneNumber: "+15550100001",
        fromPhoneNumber: "+15550002",
        target: "chat-inbound",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });
    expect(prisma.hostedMailboxItem.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.hostedMemberRouting.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    { label: "held commit with later member message", status: 200 },
    { label: "held commit with answered E1 first", status: 200, body: { answeredMailboxItemIds: ["mailbox-first"] } },
    { label: "held commit with null keys", status: 200, body: { intentId: null, idempotencyKey: null } },
    { label: "held commit with empty keys", status: 200, body: { intentId: "", idempotencyKey: "" } },
    { label: "lone held input", candidate: "none", status: 503 },
    { label: "held real send with answered E1 first", status: 409, body: { authorityCheckOnly: false, answeredMailboxItemIds: ["mailbox-first"], intentId: "intent-held", idempotencyKey: "assistant-outbox:held" } },
    { label: "lone held real send", candidate: "none", status: 503, body: { authorityCheckOnly: false, answeredMailboxItemIds: ["mailbox-first"], intentId: "intent-held", idempotencyKey: "assistant-outbox:held" } },
    { label: "held send without keys", status: 409, body: { authorityCheckOnly: false } },
    { label: "held check with intent", status: 409, body: { intentId: "intent-held" } },
    { label: "held check with idempotency", status: 409, body: { idempotencyKey: "assistant-outbox:held" } },
    { label: "held reaction check", status: 503, body: { deliveryPurpose: "reaction" } },
    { label: "held progress check", status: 503, body: { deliveryPurpose: "progress_update" } },
    { label: "held reaction send", status: 503, body: { authorityCheckOnly: false, answeredMailboxItemIds: ["mailbox-first"], intentId: "intent-held", idempotencyKey: "assistant-outbox:held", deliveryPurpose: "reaction" } },
    { label: "held progress send", status: 503, body: { authorityCheckOnly: false, answeredMailboxItemIds: ["mailbox-first"], intentId: "intent-held", idempotencyKey: "assistant-outbox:held", deliveryPurpose: "progress_update" } },
    { label: "held check with null purpose", status: 503, body: { deliveryPurpose: null } },
    { label: "sealed ambiguous commit", rowKind: "sealed", status: 503 },
    { label: "sealed real send keeps base scan cost", rowKind: "sealed", status: 503, body: { authorityCheckOnly: false, answeredMailboxItemIds: ["mailbox-first"], intentId: "intent-held", idempotencyKey: "assistant-outbox:held" } },
    { label: "absent row real send keeps base scan cost", rowKind: "absent", status: 200, body: { authorityCheckOnly: false, answeredMailboxItemIds: ["mailbox-first"], intentId: "intent-held", idempotencyKey: "assistant-outbox:held" } },
    { label: "fresh reserved commit", rowKind: "reserved", status: 503 },
    { label: "answered commit", rowKind: "answered", status: 409 },
    { label: "fallback commit", rowKind: "fallback", status: 200 },
    { label: "edit resolves its own source with no held row", candidate: "edit", status: 200 },
    { label: "self-authored echo", candidate: "echo", status: 503 },
    { label: "another chat", candidate: "other-chat", status: 503 },
    { label: "different directness", candidate: "group", status: 503 },
    { label: "older member message", candidate: "older", status: 503 },
  ])("first-turn commit boundary: $label", async ({ body, candidate = "later", rowKind = "held", status }) => {
    const prisma = createPrismaStub({ homeChatId: "chat-inbound" });
    const inbound = (suffix: string, laneSeq: bigint) => {
      const isCandidate = suffix !== "first";
      const eventId = `linq-event-${suffix}`;
      const occurredAt = new Date(Date.UTC(2026, 6, 14, 0, Number(laneSeq))).toISOString();
      const chatId = isCandidate && candidate === "other-chat" ? "chat-other" : "chat-inbound";
      const threadIsDirect = !(isCandidate && candidate === "group");
      return {
        item: { ...buildPersistedLinqMailboxItem({ dedupeKey: eventId, mailboxItemId: `mailbox-${suffix}`, occurredAt }), laneSeq },
        wake: buildHostedExecutionLinqConversationMessageWake({
          eventId, occurredAt, userId: "member-1", phoneLookupKey: "synthetic-contact",
          ...(!threadIsDirect ? { routeAuthority: { channel: "linq" as const, containerMemberId: "member-1", threadId: chatId } } : {}),
          linqMessage: {
            chatId, from: "+15550100001", isFromMe: isCandidate && candidate === "echo",
            messageId: isCandidate && candidate !== "edit" ? "message-other" : "message-first",
            parts: [{ type: "text", value: "Synthetic member message" }], threadIsDirect,
          },
        }),
      };
    };
    const first = inbound("first", 2n);
    const other = inbound("other", candidate === "older" ? 1n : 3n);
    const rows = candidate === "none" ? [first]
      : candidate === "older" ? [first, other] : [other, first];
    prisma.hostedMailboxItem.findMany.mockImplementation(async ({ where }: { where: { id?: { in: string[] } } }) =>
      rows.filter(row => !where.id || where.id.in.includes(row.item.id)).map(row => row.item));
    mocks.decodeHostedMailboxStoredPayload.mockImplementation(async ({ mailboxItemId }: { mailboxItemId: string }) =>
      rows.find(row => row.item.id === mailboxItemId)?.wake ?? null);
    const delivery = {
      acceptedAt: rowKind === "answered" ? new Date() : null,
      attemptedAt: new Date(), deliveredAt: null, lastReceiptAt: null, messageLookupKey: null,
      failedAt: rowKind === "held" || rowKind === "sealed" ? new Date() : null,
      failureCode: rowKind === "held" ? HOSTED_LINQ_INSTANT_FIRST_TURN_RETRY_REJECTED_FAILURE_CODE : null,
      payloadCiphertext: rowKind === "reserved" || rowKind === "fallback" ? null : "sealed-reply",
      payloadOwnerMemberId: rowKind === "reserved" || rowKind === "fallback" ? null : "member-1",
      payloadSchema: rowKind === "reserved" || rowKind === "fallback" ? null : "murph.hosted-linq-delivery-payload.instant-first-turn.v1",
      skippedAt: rowKind === "fallback" ? new Date() : null,
      status: rowKind === "reserved" ? "attempted" : rowKind === "fallback" ? "skipped" : rowKind === "answered" ? "accepted" : "failed",
    };
    prisma.hostedLinqDelivery.findFirst.mockImplementation(async ({ where }: { where: { sourceRef?: string } }) =>
      rowKind !== "absent" && where.sourceRef === createHostedLinqDeliverySourceRefLookupKey(first.item.dedupeKey)
        ? delivery : null);
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ authorityCheckOnly: true, replyToMessageId: "message-first", target: "chat-inbound", targetKind: "thread", ...body }),
    }));

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject(status === 200 ? { ok: true } : {
      error: {
        code: status === 409 ? "HOSTED_LINQ_INSTANT_FIRST_TURN_ALREADY_ANSWERED" : "HOSTED_LINQ_INSTANT_FIRST_TURN_OWNS_REPLY",
        retryable: status === 503,
      },
    });
    expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledTimes(rowKind === "absent" ? 1 : 0);
    expect(prisma.hostedLinqDelivery.updateMany).not.toHaveBeenCalled();
    const answeredFirst = (body?.answeredMailboxItemIds?.length ?? 0) > 0;
    const scansHeldRow = rowKind === "held" && candidate !== "edit";
    expect(prisma.hostedMailboxItem.findMany).toHaveBeenCalledTimes(
      1 + (scansHeldRow ? 1 : 0),
    );
    expect(prisma.hostedMailboxPayload.findMany).not.toHaveBeenCalled();
    expect(mocks.runWithHostedDomainRootUnwrapCache).toHaveBeenCalledTimes(
      1 + (scansHeldRow ? 2 : 1),
    );
    expect(mocks.prepareHostedDomainRootForWeb).toHaveBeenCalledWith({
      domain: "ingress",
      prepareMissing: false,
      prisma,
      reason: "linq_egress_engagement",
      userId: "member-1",
    });
    expect(mocks.decodeHostedMailboxStoredPayload).toHaveBeenCalledTimes(
      (answeredFirst || candidate === "none" || candidate === "older" || candidate === "edit" ? 1 : 2)
        + (scansHeldRow && candidate !== "none" && candidate !== "older" ? 1 : 0),
    );
    if (candidate === "edit") {
      // Matching the provider message ID selects the newest edit event; E1's
      // held delivery cannot veto an event with a different source reference.
      expect(prisma.hostedLinqDelivery.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ sourceRef: createHostedLinqDeliverySourceRefLookupKey(other.item.dedupeKey) }),
      }));
    }
  });

  it("fast-paths explicit turnCommitProbe without running send-only policy while preserving first-turn ownership", async () => {
    const prisma = createPrismaStub({ homeChatId: "chat-inbound" });
    const occurredAt = "2026-07-14T00:02:00.000Z";
    const item = buildPersistedLinqMailboxItem({
      dedupeKey: "linq-event-probe",
      mailboxItemId: "mailbox-probe",
      occurredAt,
    });
    const wake = buildHostedExecutionLinqConversationMessageWake({
      eventId: "linq-event-probe",
      occurredAt,
      userId: "member-1",
      phoneLookupKey: "synthetic-contact",
      linqMessage: {
        chatId: "chat-inbound",
        from: "+15550100001",
        isFromMe: false,
        messageId: "message-probe",
        parts: [{ type: "text", value: "Synthetic member message" }],
        threadIsDirect: true,
      },
    });
    prisma.hostedMailboxItem.findMany.mockResolvedValue([item]);
    mocks.decodeHostedMailboxStoredPayload.mockResolvedValue(wake);
    prisma.hostedLinqDelivery.findFirst.mockResolvedValue(null);
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        answeredMailboxItemIds: ["mailbox-probe"],
        authorityCheckOnly: true,
        replyToMessageId: "message-probe",
        target: "chat-inbound",
        targetKind: "thread",
        turnCommitProbe: true,
      }),
    }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      resolvedRoute: {
        directRecipientPhoneNumber: "+15550100001",
        target: "chat-inbound",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });
    // Exact answered hit skips the 100-row scan, send-only line/proactivity
    // policy, Ask completion, hostedLinqLine lookup, and chat-locked tx when
    // no instant-first-turn row exists for this chat.
    expect(prisma.hostedMailboxItem.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.hostedLinqLine.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(mocks.acquireHostedLinqChatOwnershipLockTx).not.toHaveBeenCalled();
    expect(mocks.readGameProposalDeliveryPlayers).not.toHaveBeenCalled();
    expect(mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx).not.toHaveBeenCalled();
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    expect(mocks.prepareHostedDomainRootForWeb).toHaveBeenCalledTimes(1);

    // When an instant-first-turn row exists for the chat, turnCommitProbe enters
    // the chat-locked transaction (after pre-tx KMS prewarm) and enforces first-turn ownership.
    prisma.$transaction.mockClear();
    mocks.prepareHostedDomainRootForWeb.mockClear();
    mocks.acquireHostedLinqChatOwnershipLockTx.mockClear();
    prisma.hostedLinqDelivery.findFirst.mockResolvedValue({
      acceptedAt: new Date(Date.now() - 500),
      attemptedAt: new Date(Date.now() - 1_000),
      deliveredAt: null,
      failedAt: null,
      failureCode: null,
      id: "hld_first_turn_answered",
      lastReceiptAt: null,
      messageLookupKey: "msg-lookup-answered",
      payloadCiphertext: null,
      payloadOwnerMemberId: null,
      payloadSchema: null,
      skippedAt: null,
      status: "accepted",
    });

    const answeredResponse = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        answeredMailboxItemIds: ["mailbox-probe"],
        authorityCheckOnly: true,
        replyToMessageId: "message-probe",
        target: "chat-inbound",
        targetKind: "thread",
        turnCommitProbe: true,
      }),
    }));

    expect(answeredResponse.status).toBe(409);
    await expect(answeredResponse.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_LINQ_INSTANT_FIRST_TURN_ALREADY_ANSWERED",
      },
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mocks.acquireHostedLinqChatOwnershipLockTx).toHaveBeenCalledTimes(1);
    expect(mocks.prepareHostedDomainRootForWeb).toHaveBeenCalledTimes(1);
    expect(mocks.prepareHostedDomainRootForWeb.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.$transaction.mock.invocationCallOrder[0],
    );
  });

  it("rejects malformed turnCommitProbe shapes with 400", async () => {
    mocks.getPrisma.mockReturnValue(createPrismaStub({ homeChatId: "chat-inbound" }));
    for (const badBody of [
      { authorityCheckOnly: false, replyToMessageId: "msg-1", target: "chat-inbound", targetKind: "thread", turnCommitProbe: true },
      { authorityCheckOnly: true, idempotencyKey: "assistant-outbox:1", replyToMessageId: "msg-1", target: "chat-inbound", targetKind: "thread", turnCommitProbe: true },
      { authorityCheckOnly: true, deliveryPurpose: "reaction", replyToMessageId: "msg-1", target: "chat-inbound", targetKind: "thread", turnCommitProbe: true },
      { authorityCheckOnly: true, target: "chat-inbound", targetKind: "thread", turnCommitProbe: true },
      { authorityCheckOnly: true, replyToMessageId: "msg-1", target: "chat-inbound", targetKind: "thread", turnCommitProbe: "yes" },
    ]) {
      const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(badBody),
      }));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "HOSTED_LINQ_EGRESS_TURN_COMMIT_PROBE_INVALID" },
      });
    }
  });

  it.each([
    {
      expectedCode: "HOSTED_LINQ_INSTANT_FIRST_TURN_OWNS_REPLY",
      expectedRetryable: true,
      expectedStatus: 503,
      label: "an ambiguous encrypted Web reply",
      row: {
        acceptedAt: null,
        deliveredAt: null,
        failedAt: new Date("2026-07-14T00:05:00.000Z"),
        failureCode: "LINQ_SEND_FAILED",
        lastReceiptAt: null,
        messageLookupKey: null,
        payloadCiphertext: "sealed-reply", payloadOwnerMemberId: "member_synthetic",
        payloadSchema: "murph.hosted-linq-delivery-payload.instant-first-turn.v1",
        skippedAt: null,
        status: "failed",
      },
    },
    {
      expectedCode: "HOSTED_LINQ_INSTANT_FIRST_TURN_OWNS_REPLY",
      expectedRetryable: true,
      expectedStatus: 503,
      label: "an uncertified failed empty Web reply",
      row: {
        acceptedAt: null,
        deliveredAt: null,
        failedAt: new Date("2026-07-14T00:05:00.000Z"),
        failureCode: "LINQ_SEND_FAILED",
        lastReceiptAt: null,
        messageLookupKey: null,
        payloadCiphertext: null, payloadOwnerMemberId: null,
        payloadSchema: null,
        skippedAt: null,
        status: "failed",
      },
    },
    {
      expectedCode: "HOSTED_LINQ_INSTANT_FIRST_TURN_ALREADY_ANSWERED",
      expectedRetryable: false,
      expectedStatus: 409,
      label: "an accepted Web reply",
      row: {
        acceptedAt: new Date("2026-07-14T00:05:00.000Z"),
        deliveredAt: null,
        failedAt: null,
        failureCode: null,
        lastReceiptAt: null,
        messageLookupKey: "hbidx:linq-message:accepted",
        payloadCiphertext: null, payloadOwnerMemberId: null,
        payloadSchema: null,
        skippedAt: null,
        status: "accepted",
      },
    },
  ].flatMap((testCase) => [true, false].map((authorityCheckOnly) => ({
    ...testCase,
    authorityCheckOnly,
  }))))("blocks runtime authority for $label when authorityCheckOnly=$authorityCheckOnly", async ({
    authorityCheckOnly,
    expectedCode,
    expectedRetryable,
    expectedStatus,
    row,
  }) => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });
    mockPersistedLinqInbound({
      chatId: "chat-inbound",
      dedupeKey: "linq-event-owned",
      mailboxItemId: "mailbox-owned",
      messageId: "linq-message-owned",
      occurredAt: "2026-07-14T00:04:47.000Z",
      prisma,
      threadIsDirect: true,
    });
    prisma.hostedLinqDelivery.findFirst.mockResolvedValueOnce(row);
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          answeredMailboxItemIds: ["mailbox-owned"],
          authorityCheckOnly,
          ...(authorityCheckOnly
            ? {}
            : { idempotencyKey: "assistant-outbox:owned-first-turn" }),
          replyToMessageId: "linq-message-owned",
          target: "chat-inbound",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(expectedStatus);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: expectedCode,
        retryable: expectedRetryable,
      },
    });
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "a skipped Web reply",
      row: {
        acceptedAt: null,
        deliveredAt: null,
        failedAt: null,
        failureCode: null,
        lastReceiptAt: null,
        messageLookupKey: null,
        payloadCiphertext: null, payloadOwnerMemberId: null,
        payloadSchema: null,
        skippedAt: new Date("2026-07-14T00:05:00.000Z"),
        status: "skipped",
      },
    },
    {
      label: "a certified first-dispatch rejected Web reply",
      row: {
        acceptedAt: null,
        deliveredAt: null,
        failedAt: new Date("2026-07-14T00:05:00.000Z"),
        failureCode: "HOSTED_LINQ_INSTANT_FIRST_TURN_FIRST_DISPATCH_REJECTED",
        lastReceiptAt: null,
        messageLookupKey: null,
        payloadCiphertext: null, payloadOwnerMemberId: null,
        payloadSchema: null,
        skippedAt: null,
        status: "failed",
      },
    },
  ])("allows runtime provider entry after $label", async ({ row }) => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });
    mockPersistedLinqInbound({
      chatId: "chat-inbound",
      dedupeKey: "linq-event-fallback",
      mailboxItemId: "mailbox-fallback",
      messageId: "linq-message-fallback",
      occurredAt: "2026-07-14T00:04:47.000Z",
      prisma,
      threadIsDirect: true,
    });
    prisma.hostedLinqDelivery.findFirst.mockResolvedValueOnce(row);
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          answeredMailboxItemIds: ["mailbox-fallback"],
          authorityCheckOnly: false,
          idempotencyKey: "assistant-outbox:fallback-first-turn",
          replyToMessageId: "linq-message-fallback",
          target: "chat-inbound",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      providerDispatchClaimed: true,
    });
    expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
  });

  it("recovers exact direct-inbound authority when the runtime mailbox sidecar is missing", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });
    mockPersistedLinqInbound({
      chatId: "chat-inbound",
      dedupeKey: "linq-event-recovered",
      mailboxItemId: "mailbox-recovered",
      messageId: "linq-message-recovered",
      occurredAt: "2026-07-14T00:06:47.000Z",
      prisma,
      threadIsDirect: true,
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      replyToMessageId: "linq-message-recovered",
      target: "chat-inbound",
      targetKind: "thread",
    })).resolves.toMatchObject({
      resolvedRoute: {
        directRecipientPhoneNumber: "+15550100001",
        fromPhoneNumber: "+15550002",
        target: "chat-inbound",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });

    expect(prisma.hostedMailboxItem.findMany).toHaveBeenCalledWith({
      orderBy: { laneSeq: "desc" },
      select: expect.any(Object),
      take: 100,
      where: expect.objectContaining({
        kind: "conversation.message",
        lane: "conversation",
        userId: "member-1",
      }),
    });
    expect(prisma.hostedMemberRouting.findUnique).not.toHaveBeenCalled();
  });

  it("keeps recovered group mailbox rows unauthorized without a live route", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });
    mockPersistedLinqInbound({
      chatId: "chat-former-group",
      dedupeKey: "linq-event-former-group",
      mailboxItemId: "mailbox-former-group",
      messageId: "linq-message-former-group",
      occurredAt: "2026-07-14T00:07:47.000Z",
      prisma,
      threadIsDirect: false,
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      replyToMessageId: "linq-message-former-group",
      target: "chat-former-group",
      targetKind: "thread",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });
  });

  it("batches the maximum answered and recent mailbox authority scan", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });
    const occurredAt = "2026-07-14T00:08:47.000Z";
    const answeredMailboxItemIds = Array.from(
      { length: 100 },
      (_, index) => `mailbox-answered-${index}`,
    );
    const answeredRows = answeredMailboxItemIds.map((mailboxItemId, index) =>
      buildPersistedLinqMailboxItem({
        dedupeKey: `linq-event-answered-${index}`,
        mailboxItemId,
        occurredAt,
        payloadRef: `hosted-mailbox-payload:${mailboxItemId}`,
      }));
    const recentRows = Array.from(
      { length: 100 },
      (_, index) => buildPersistedLinqMailboxItem({
        dedupeKey: `linq-event-recent-${index}`,
        mailboxItemId: `mailbox-recent-${index}`,
        occurredAt,
        payloadRef: `hosted-mailbox-payload:mailbox-recent-${index}`,
      }),
    );
    const candidates = [...answeredRows].reverse().concat(recentRows);
    prisma.hostedMailboxItem.findMany
      .mockResolvedValueOnce(answeredRows)
      .mockResolvedValueOnce(recentRows);
    prisma.hostedMailboxPayload.findMany.mockResolvedValue(
      candidates.map((item) => ({
        mailboxItemId: item.id,
        payloadCiphertext: `sidecar:${item.id}`,
      })),
    );

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      answeredMailboxItemIds,
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      replyToMessageId: "linq-message-unmatched",
      target: "chat-unmatched",
      targetKind: "thread",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });

    expect(prisma.hostedMailboxItem.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.hostedMailboxPayload.findMany).toHaveBeenCalledTimes(2);
    expect(mocks.runWithHostedDomainRootUnwrapCache).toHaveBeenCalledTimes(1);
    expect(prisma.hostedMailboxItem.findMany).toHaveBeenNthCalledWith(1, {
      select: expect.any(Object),
      where: {
        createdAt: { gt: expect.any(Date) },
        id: { in: answeredMailboxItemIds },
        kind: "conversation.message",
        lane: "conversation",
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: expect.any(Date) } },
        ],
        userId: "member-1",
      },
    });
    expect(prisma.hostedMailboxItem.findMany).toHaveBeenNthCalledWith(2, {
      orderBy: { laneSeq: "desc" },
      select: expect.any(Object),
      take: 100,
      where: {
        createdAt: { gt: expect.any(Date) },
        kind: "conversation.message",
        lane: "conversation",
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: expect.any(Date) } },
        ],
        userId: "member-1",
      },
    });
    expect(prisma.hostedMailboxPayload.findMany).toHaveBeenNthCalledWith(1, {
      select: {
        mailboxItemId: true,
        payloadCiphertext: true,
      },
      where: {
        mailboxItem: {
          createdAt: { gt: expect.any(Date) },
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: expect.any(Date) } },
          ],
        },
        mailboxItemId: {
          in: [...answeredRows].reverse().map((item) => item.id),
        },
        userId: "member-1",
      },
    });
    expect(prisma.hostedMailboxPayload.findMany).toHaveBeenNthCalledWith(2, {
      select: {
        mailboxItemId: true,
        payloadCiphertext: true,
      },
      where: {
        mailboxItem: {
          createdAt: { gt: expect.any(Date) },
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: expect.any(Date) } },
          ],
        },
        mailboxItemId: {
          in: recentRows.map((item) => item.id),
        },
        userId: "member-1",
      },
    });
    expect(mocks.decodeHostedMailboxStoredPayload).toHaveBeenCalledTimes(200);
    expect(mocks.decodeHostedMailboxStoredPayload.mock.calls.map(
      ([decodeInput]) => decodeInput.mailboxItemId,
    )).toEqual(candidates.map((item) => item.id));
    expect(mocks.decodeHostedMailboxStoredPayload.mock.calls.map(
      ([decodeInput]) => decodeInput.payloadCiphertext,
    )).toEqual(candidates.map((item) => `sidecar:${item.id}`));

    const answeredQuery = prisma.hostedMailboxItem.findMany.mock.calls[0][0];
    const recentQuery = prisma.hostedMailboxItem.findMany.mock.calls[1][0];
    const payloadQuery = prisma.hostedMailboxPayload.findMany.mock.calls[0][0];
    expect(answeredQuery.where.createdAt.gt).toEqual(
      recentQuery.where.createdAt.gt,
    );
    expect(answeredQuery.where.OR[1].expiresAt.gt).toBe(
      recentQuery.where.OR[1].expiresAt.gt,
    );
    expect(payloadQuery.where.mailboxItem).toEqual({
      createdAt: answeredQuery.where.createdAt,
      OR: answeredQuery.where.OR,
    });
    // Pinned independently of the source constant: this scan must never reach
    // past the mailbox retention window, or it would look for rows the
    // retention sweep has already deleted.
    expect(
      answeredQuery.where.OR[1].expiresAt.gt.getTime()
      - answeredQuery.where.createdAt.gt.getTime(),
    ).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("keeps malformed refs outside payload reads and foreign rows outside decrypts", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });
    const malformedMemberItem = buildPersistedLinqMailboxItem({
      dedupeKey: "linq-event-malformed-sidecar",
      mailboxItemId: "mailbox-malformed-sidecar",
      occurredAt: "2026-07-14T00:09:47.000Z",
      payloadRef: "hosted-mailbox-payload:mailbox-other",
    });
    const foreignMemberItem = buildPersistedLinqMailboxItem({
      dedupeKey: "linq-event-foreign-sidecar",
      mailboxItemId: "mailbox-foreign-sidecar",
      occurredAt: "2026-07-14T00:09:48.000Z",
      payloadRef: "hosted-mailbox-payload:mailbox-foreign-sidecar",
      userId: "member-2",
    });
    prisma.hostedMailboxItem.findMany
      .mockResolvedValueOnce([malformedMemberItem, foreignMemberItem])
      .mockResolvedValueOnce([]);

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      answeredMailboxItemIds: [
        foreignMemberItem.id,
        malformedMemberItem.id,
      ],
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      replyToMessageId: "linq-message-unmatched",
      target: "chat-unmatched",
      targetKind: "thread",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });

    expect(prisma.hostedMailboxPayload.findMany).not.toHaveBeenCalled();
    expect(mocks.decodeHostedMailboxStoredPayload).toHaveBeenCalledTimes(1);
    expect(mocks.decodeHostedMailboxStoredPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        mailboxItemId: malformedMemberItem.id,
        payloadCiphertext: null,
        payloadInlineCiphertext: null,
        userId: "member-1",
      }),
    );
  });

  it.each([
    {
      label: "another member",
      mailboxUserId: "member-2",
      persistedChatId: "chat-inbound",
      persistedMessageId: "linq-message-current",
      requestedChatId: "chat-inbound",
      requestedMessageId: "linq-message-current",
      threadIsDirect: true,
    },
    {
      label: "a group thread",
      mailboxUserId: "member-1",
      persistedChatId: "chat-inbound",
      persistedMessageId: "linq-message-current",
      requestedChatId: "chat-inbound",
      requestedMessageId: "linq-message-current",
      threadIsDirect: false,
    },
    {
      label: "unknown directness",
      mailboxUserId: "member-1",
      persistedChatId: "chat-inbound",
      persistedMessageId: "linq-message-current",
      requestedChatId: "chat-inbound",
      requestedMessageId: "linq-message-current",
      threadIsDirect: null,
    },
    {
      label: "a different target",
      mailboxUserId: "member-1",
      persistedChatId: "chat-other",
      persistedMessageId: "linq-message-current",
      requestedChatId: "chat-inbound",
      requestedMessageId: "linq-message-current",
      threadIsDirect: true,
    },
    {
      label: "a different provider reply",
      mailboxUserId: "member-1",
      persistedChatId: "chat-inbound",
      persistedMessageId: "linq-message-other",
      requestedChatId: "chat-inbound",
      requestedMessageId: "linq-message-current",
      threadIsDirect: true,
    },
    {
      label: "a missing provider reply anchor",
      mailboxUserId: "member-1",
      persistedChatId: "chat-inbound",
      persistedMessageId: "linq-message-current",
      requestedChatId: "chat-inbound",
      requestedMessageId: null,
      threadIsDirect: true,
    },
  ])("rejects answered mailbox proof for $label", async ({
    mailboxUserId,
    persistedChatId,
    persistedMessageId,
    requestedChatId,
    requestedMessageId,
    threadIsDirect,
  }) => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });
    mockPersistedLinqInbound({
      chatId: persistedChatId,
      dedupeKey: "linq-event-current",
      mailboxItemId: "mailbox-current",
      messageId: persistedMessageId,
      occurredAt: "2026-07-14T00:02:47.000Z",
      prisma,
      threadIsDirect,
      userId: mailboxUserId,
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      answeredMailboxItemIds: ["mailbox-current"],
      authorityCheckOnly: false,
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      replyToMessageId: requestedMessageId,
      target: requestedChatId,
      targetKind: "thread",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });
  });

  it("rejects unbounded answered mailbox authority payloads", async () => {
    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          answeredMailboxItemIds: Array.from(
            { length: 101 },
            (_, index) => `mailbox-${index}`,
          ),
          authorityCheckOnly: true,
          replyToMessageId: "linq-message-current",
          target: "chat-inbound",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_LINQ_ENGAGEMENT_ANSWERED_MAILBOX_ITEM_IDS_TOO_MANY",
      },
    });
  });

  it("keeps stale explicit direct-recipient targets strict", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });

    await expect(assertHostedLinqRecentInboundEngagementForRuntime({
      authorityCheckOnly: false,
      directRecipientPhoneNumber: "+15550100001",
      memberId: "member-1",
      prisma: asRuntimeEngagementPrisma(prisma),
      target: "chat-stale-home",
      targetKind: "explicit",
    })).rejects.toMatchObject({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
    });

    expect(mocks.readHostedMemberRoutingPrivateState).not.toHaveBeenCalled();
  });

  it.each([
    { authorityCheckOnly: undefined, label: "missing" },
    { authorityCheckOnly: "false", label: "non-boolean" },
  ])("rejects $label authorityCheckOnly", async ({ authorityCheckOnly }) => {
    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          ...(authorityCheckOnly === undefined ? {} : { authorityCheckOnly }),
          target: "chat-home",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_LINQ_EGRESS_AUTHORITY_CHECK_ONLY_INVALID",
      },
    });
    expect(mocks.getPrisma).not.toHaveBeenCalled();
  });

  it("requires an explicit idempotency key even when retired currentInbound proof is supplied", async () => {
    const prisma = createPrismaStub({
      threadRouteContainerMemberId: "member-1",
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: false,
          currentInbound: {
            dedupeKey: "linq-event-retired",
            eventId: "linq-event-retired",
            mailboxItemId: "mailbox-retired",
            occurredAt: "2026-07-14T00:02:47.000Z",
            replyToMessageId: "linq-message-retired",
            target: "chat-external",
          },
          target: "chat-external",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_LINQ_PROVIDER_DISPATCH_IDEMPOTENCY_REQUIRED",
      },
    });
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
  });

  it("accepts a voice transcript fallback identity after route authority", async () => {
    const observedOrder: string[] = [];
    const prisma = createPrismaStub({
      homeChatId: "chat-home",
    });
    mocks.acquireHostedMemberHomeLinqRouteLockTx.mockImplementationOnce(async () => {
      observedOrder.push("member-home");
    });
    mocks.acquireHostedLinqChatOwnershipLockTx.mockImplementationOnce(async () => {
      observedOrder.push("chat");
    });
    prisma.hostedLinqDelivery.createMany.mockImplementationOnce(async () => {
      observedOrder.push("provider-dispatch");
      return { count: 1 };
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: false,
          idempotencyKey:
            "linq-voice-memo-transcript:assistant-outbox:intent-home",
          target: "chat-home",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      providerDispatchClaimed: true,
      resolvedRoute: {
        target: "chat-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });
    expect(observedOrder).toEqual([
      "chat",
      "member-home",
      "provider-dispatch",
    ]);
    expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        idempotencyKey: createHostedLinqDeliveryIdempotencyLookupKey(
          "linq-voice-memo-transcript:assistant-outbox:intent-home",
        ),
        sourceRef: createHostedLinqDeliverySourceRefLookupKey(
          "linq-voice-memo-transcript:assistant-outbox:intent-home",
        ),
        status: "provider_dispatch_started",
      })],
      skipDuplicates: true,
    });
  });

  it("revalidates Assistant Ask authority before claiming provider dispatch", async () => {
    const observedOrder: string[] = [];
    const prisma = createPrismaStub({
      threadRouteContainerMemberId: "member-1",
    });
    prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
    mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx
      .mockImplementationOnce(async () => {
        observedOrder.push("assistant-ask-authority");

      });
    prisma.hostedLinqDelivery.createMany.mockImplementationOnce(async () => {
      observedOrder.push("provider-dispatch");
      return { count: 1 };
    });
    mocks.getPrisma.mockReturnValue(prisma);
    const completionId = "aask_done_authorized";
    const idempotencyKey = "reviewed-assistant-ask-completion:authorized";

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          answeredMailboxItemIds: [completionId],
          assistantAskCompletionExpiresAt: "2026-07-16T12:10:00.000Z",
          assistantAskFallback: false,
          authorityCheckOnly: false,
          idempotencyKey,
          target: "chat-authorized-group",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    const responseBody = await response.json();
    expect(responseBody).toMatchObject({
      ok: true,
      providerDispatchClaimed: true,
      resolvedRoute: {
        target: "chat-authorized-group",
        targetKind: "thread",
        threadIsDirect: false,
      },
    });
    expect(responseBody).not.toHaveProperty("threadIsDirect");
    expect(
      mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx,
    ).toHaveBeenCalledWith({
      answeredMailboxItemIds: [completionId],
      assistantAskCompletionExpiresAt: "2026-07-16T12:10:00.000Z",
      assistantAskFallback: false,
      boundRuntimeMemberId: "member-1",
      idempotencyKey,
      tx: expect.objectContaining({
        hostedLinqDelivery: prisma.hostedLinqDelivery,
      }),
    });
    expect(observedOrder).toEqual([
      "assistant-ask-authority",
      "provider-dispatch",
    ]);
  });

  it("keeps legacy Assistant Ask Linq egress compatible without an anchor", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-home",
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: false,
          idempotencyKey: "assistant-ask-completion:legacy",
          target: "chat-home",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      providerDispatchClaimed: true,
      resolvedRoute: {
        target: "chat-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });
    expect(
      mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx,
    ).toHaveBeenCalledWith({
      answeredMailboxItemIds: [],
      assistantAskCompletionExpiresAt: undefined,
      assistantAskFallback: undefined,
      boundRuntimeMemberId: "member-1",
      idempotencyKey: "assistant-ask-completion:legacy",
      tx: expect.objectContaining({
        hostedLinqDelivery: prisma.hostedLinqDelivery,
      }),
    });
    expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledTimes(1);
  });

  it.each(["revoked", "expired"])(
    "does not claim provider dispatch when Assistant Ask authority is %s",
    async () => {
      const prisma = createPrismaStub({
        threadRouteContainerMemberId: "member-1",
      });
      mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx
        .mockResolvedValueOnce({ assistantAskFallbackRequired: true });
      mocks.getPrisma.mockReturnValue(prisma);

      const response = await postHostedLinqEgressEngagement(
        new Request("https://internal.example.test/engagement", {
          body: JSON.stringify({
            answeredMailboxItemIds: ["aask_done_stale"],
            assistantAskCompletionExpiresAt: "2026-07-16T12:10:00.000Z",
            assistantAskFallback: false,
            authorityCheckOnly: false,
            idempotencyKey: "reviewed-assistant-ask-completion:stale",
            target: "chat-authorized-group",
            targetKind: "thread",
          }),
          headers: {
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        assistantAskFallbackRequired: true,
        ok: true,
        resolvedRoute: {
          target: "chat-authorized-group",
          targetKind: "thread",
          threadIsDirect: false,
        },
      });
      expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    },
  );

  it("claims provider dispatch for an already-fixed Assistant Ask fallback", async () => {
    const prisma = createPrismaStub({
      threadRouteContainerMemberId: "member-1",
    });
    prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          answeredMailboxItemIds: ["aask_done_safe"],
          assistantAskCompletionExpiresAt: "2026-07-16T12:10:00.000Z",
          assistantAskFallback: true,
          authorityCheckOnly: false,
          idempotencyKey: "reviewed-assistant-ask-completion:safe",
          target: "chat-authorized-group",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      providerDispatchClaimed: true,
      resolvedRoute: {
        target: "chat-authorized-group",
        targetKind: "thread",
        threadIsDirect: false,
      },
    });
    expect(
      mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx,
    ).toHaveBeenCalledWith(expect.objectContaining({
      assistantAskFallback: true,
    }));
    expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledTimes(1);
  });

  it("does not claim provider dispatch when the completion anchor is missing", async () => {
    const prisma = createPrismaStub({
      threadRouteContainerMemberId: "member-1",
    });
    mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx
      .mockRejectedValueOnce(hostedOnboardingError({
        code: "HOSTED_ASSISTANT_ASK_DELIVERY_AUTHORITY_MISMATCH",
        httpStatus: 403,
        message: "Hosted Assistant Ask delivery authority is no longer valid.",
        retryable: false,
      }));
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          answeredMailboxItemIds: [],
          authorityCheckOnly: false,
          idempotencyKey: "reviewed-assistant-ask-completion:missing-anchor",
          target: "chat-authorized-group",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_ASSISTANT_ASK_DELIVERY_AUTHORITY_MISMATCH",
        retryable: false,
      },
    });
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
  });

  it.each([
    { conversationThreadId: null, directRecipientPhoneNumber: "+15550100001", fromPhoneNumber: null, target: "chat-group", targetKind: "thread", threadIsDirect: false },
    { conversationThreadId: null, directRecipientPhoneNumber: "+15550100001", fromPhoneNumber: null, target: "+15550100003", targetKind: "participant", threadIsDirect: true },
    { target: "chat-home", targetKind: "thread", threadIsDirect: true },
  ])("rejects invalid expected routes before acquiring database authority %#", async (expectedResolvedRoute) => {
    const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ authorityCheckOnly: false, target: "chat-home", targetKind: "thread", expectedResolvedRoute }),
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "HOSTED_LINQ_EGRESS_RESOLVED_ROUTE_INVALID" } });
    expect(mocks.getPrisma).not.toHaveBeenCalled();
  });

  it.each(["valid", "missing", "other-member", "other-route", "other-key"])(
    "requires canonical private Ask evidence before exempting dormant outreach: %s",
    async (evidence) => {
      const prisma = createPrismaStub({ homeChatId: "chat-home" });
      prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
      const completionId = "aask_done_private_reply";
      const idempotencyKey = createHostedExecutionPrivateAssistantAskCompletionDeliveryKey(completionId);
      if (evidence !== "missing") {
        mocks.readHostedMailboxWakeByItemId.mockResolvedValue(buildHostedExecutionAssistantNotificationRequestedWake({
          eventId: completionId,
          memberId: evidence === "other-member" ? "member-other" : "member-1",
          occurredAt: new Date().toISOString(),
          notification: {
            deliveryDedupeToken: idempotencyKey,
            deliveryDispatchMode: "queue-only",
            deliveryIdempotencyKey: evidence === "other-key" ? "different-key" : idempotencyKey,
            instructions: "Deliver the requested private answer.",
            privateAssistantAskCompletion: { expiresAt: new Date(Date.now() + 60_000).toISOString(), requestId: "aask_private_request" },
            responsePolicy: { kind: "require_send_exact_text", text: "Your requested private answer." },
            route: {
              actorId: null, channel: "linq", identityId: null, threadId: null, threadIsDirect: true,
              delivery: { kind: "thread", target: evidence === "other-route" ? "chat-other" : "chat-home" },
            },
          },
        }));
      }
      mocks.getPrisma.mockReturnValue(prisma);
      const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ authorityCheckOnly: false, answeredMailboxItemIds: [completionId], idempotencyKey, target: "chat-home", targetKind: "thread" }),
      }));
      expect(response.status).toBe(200);
      if (evidence === "valid") {
        await expect(response.json()).resolves.toMatchObject({ providerDispatchClaimed: true });
        expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
      } else {
        await expect(response.json()).resolves.toMatchObject({ deliveryBlockCode: "automation_engagement_paused" });
        expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["game-talk:game:note", "game-change:game:change", "game-evening:game:day", "game-missed:game:day", "game-recap:game"])("resolves the saved %s target before game validation and refuses a second route change at dispatch", async idempotencyKey => {
    const lineKey = createHostedPhoneLookupKey("+15555550100")!;
    const prisma = createPrismaStub({ threadRouteContainerMemberId: "member-1", threadRouteAccountLookupKey: lineKey, activeMemberAccess: true });
    prisma.hostedLinqGroupLineMove.findMany.mockResolvedValue([{ id: "synthetic-move" }]);
    Object.assign(prisma.hostedLinqGroupLineMove, { findFirst: vi.fn().mockResolvedValue({ id: "synthetic-move" }) });
    const oldKeys = contactPrivacy.createHostedExternalThreadIdentityLookupKeyReadCandidates({ channel: "linq", threadId: "chat-before" });
    prisma.hostedThreadRoute.findMany.mockImplementation(async args => {
      const where = args.where;
      return where.threadIdentityLookupKey.in.some((key: string) => oldKeys.includes(key)) ? [] : [buildHostedLinqRouteRow("member-1", lineKey)];
    });
    vi.spyOn(await import("@/src/lib/hosted-routing/assistant-notification-destination"), "readHostedThreadContainerLinqRouteAuthorities").mockResolvedValue({
      authorities: new Map([["member-1", { channel: "linq", accountLookupKey: lineKey, containerMemberId: "member-1", threadId: "chat-after" }]]),
      nonLinqContainerMemberIds: new Set(), missingContainerMemberIds: new Set(), unavailableContainerMemberIds: new Set(),
    });
    mocks.gameCurrentOverride = async () => true;
    mocks.getPrisma.mockReturnValue(prisma);
    const request = (body: Record<string, unknown>) => new Request("https://internal.example.test/engagement", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idempotencyKey, targetKind: "thread", ...body }),
    });
    const prepared = await postHostedLinqEgressEngagement(request({ authorityCheckOnly: true, target: "chat-before" }));
    expect(prepared.status).toBe(200);
    const body = await prepared.json();
    expect(body.resolvedRoute).toMatchObject({ target: "chat-after", conversationThreadId: expect.any(String), threadIsDirect: false });
    expect(mocks.readGameProposalDeliveryPlayers).toHaveBeenCalledWith(idempotencyKey, "member-1", "chat-after");
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    const sent = await postHostedLinqEgressEngagement(request({ authorityCheckOnly: false, target: "chat-after", expectedResolvedRoute: body.resolvedRoute }));
    expect(sent.status).toBe(200); expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
    prisma.hostedThreadRoute.findMany.mockResolvedValue([buildHostedLinqRouteRow("another-container", lineKey)]);
    const changed = await postHostedLinqEgressEngagement(request({ authorityCheckOnly: false, target: "chat-after", expectedResolvedRoute: body.resolvedRoute }));
    expect(changed.status).toBe(403); expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
  });

  it("returns retryable 503 instead of 403 when group move route authority lookup is temporarily unavailable", async () => {
    const lineKey = createHostedPhoneLookupKey("+15555550100")!;
    const prisma = createPrismaStub({ threadRouteContainerMemberId: "member-1", threadRouteAccountLookupKey: lineKey, activeMemberAccess: true });
    prisma.hostedLinqGroupLineMove.findMany.mockResolvedValue([{ id: "synthetic-move" }]);
    prisma.hostedThreadRoute.findMany.mockResolvedValue([]);
    vi.spyOn(await import("@/src/lib/hosted-routing/assistant-notification-destination"), "readHostedThreadContainerLinqRouteAuthorities").mockResolvedValue({
      authorities: new Map(),
      nonLinqContainerMemberIds: new Set(),
      missingContainerMemberIds: new Set(),
      unavailableContainerMemberIds: new Set(["member-1"]),
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        authorityCheckOnly: true,
        idempotencyKey: "assistant-cron:group-room-model-consolidation:occ_1",
        target: "chat-before",
        targetKind: "thread",
      }),
    }));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_LINQ_GROUP_ROUTE_UNAVAILABLE",
        retryable: true,
      },
    });
  });

  it("classifies group container route mismatches into confirmed orphan (403), proven move race (409), or unrelated stale target (403)", async () => {
    const prisma = createPrismaStub({ activeMemberAccess: true });
    prisma.hostedMemberRouting.findUnique.mockResolvedValue(null);
    prisma.hostedThreadContainer.findUnique.mockResolvedValue({ memberId: "member-1" });
    mocks.getPrisma.mockReturnValue(prisma);

    // 1. Confirmed orphaned group (no live Linq hostedThreadRoute for this container) -> 403 HOSTED_LINQ_GROUP_ROUTE_ORPHANED.
    prisma.hostedThreadRoute.findMany.mockResolvedValue([]);
    const orphaned = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        authorityCheckOnly: true,
        idempotencyKey: "assistant-cron:group-room-model-consolidation:occ_orphan",
        target: "chat-left-group",
        targetKind: "thread",
      }),
    }));
    expect(orphaned.status).toBe(403);
    await expect(orphaned.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_LINQ_GROUP_ROUTE_ORPHANED",
        retryable: false,
      },
    });

    // 2. Live group container + adopted line move from this target -> 409 HOSTED_LINQ_GROUP_ROUTE_CHANGED (retryable).
    prisma.hostedThreadRoute.findMany.mockImplementation(async (args) =>
      args.where?.containerMemberId === "member-1"
        ? [{ channel: "linq", containerMemberId: "member-1" }]
        : [],
    );
    prisma.hostedLinqGroupLineMove.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "move-adopted-mid-flight" }]);
    const moved = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        authorityCheckOnly: true,
        idempotencyKey: "assistant-cron:group-room-model-consolidation:occ_race",
        target: "chat-old-before-move",
        targetKind: "thread",
      }),
    }));
    expect(moved.status).toBe(409);
    await expect(moved.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_LINQ_GROUP_ROUTE_CHANGED",
        retryable: true,
      },
    });

    // 3. Live group container + unrelated target (no move from target) -> generic 403 mismatch (non-archiving, non-retryable).
    prisma.hostedLinqGroupLineMove.findMany.mockResolvedValue([]);
    const unrelated = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        authorityCheckOnly: true,
        idempotencyKey: "assistant-cron:group-room-model-consolidation:occ_unrelated",
        target: "chat-unrelated-room",
        targetKind: "thread",
      }),
    }));
    expect(unrelated.status).toBe(403);
    await expect(unrelated.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
        retryable: false,
      },
    });
  });

  it.each(["exact", "extra", "missing", "blocked", "departed", "provider-stale", "outside-join", "unjoined-started", "unjoined-recap", "rotation", "added-after-prepare", "shrunk-recap", "outsider-after-shrink", "rematch-current", "rematch-two-human", "rematch-stale", "rematch-legacy"])("rechecks group game authority through real Linq egress: %s", async scenario => {
    const prisma = Object.assign(createPrismaStub({ threadRouteContainerMemberId: "member-1", activeMemberAccess: true }), {
      gameBlock: { findFirst: vi.fn().mockResolvedValue(scenario === "blocked" ? { blockerMemberId: "person-b" } : null) },
      gameReport: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    });
    prisma.$transaction.mockImplementation(async operation => operation(prisma));
    Object.assign(prisma.hostedMember, { findFirst: vi.fn().mockResolvedValue(null) });
    const rematch = scenario.startsWith("rematch-");
    const people = scenario === "rematch-two-human" ? ["person-a", "person-b"] : ["person-a", "person-b", "person-c"];
    prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
    prisma.hostedMailboxItem.findFirst.mockResolvedValue(null);
    const shrunk = scenario === "shrunk-recap" || scenario === "outsider-after-shrink";
    const game = { id: "game", maxPlayers: 10, createdBy: people[0], status: "live", previousGameId: null,
      chatContainerMemberId: "member-1", invitees: people.slice(1).map(memberId => ({ memberId, recipientLookupKey: null })),
      players: people.slice(0, rematch ? 1 : scenario.startsWith("unjoined") ? 2 : 3).map((memberId, seat) => ({ memberId, seat: scenario === "outside-join" && seat === 2 ? 10 : seat, leftAt: (scenario === "departed" && seat === 1) || (shrunk && seat === 2) ? new Date("2026-01-01T00:00:00Z") : null })) };
    mocks.getPrisma.mockReturnValue(prisma);
    const handles = people.map(id => `${id}@example.test`);
    const { gameAudienceKeys } = await import("@/src/lib/game/audience");
    const key = gameAudienceKeys(handles.map(value => ({ kind: "email" as const, value }))).current;
    const current = { ...game, terms: { v: 1, versions: [{ n: 2, fromDay: 0, schedule: { count: 5 }, stakes: [] }] }, inviteExpiresAt: null, audienceKey: key, ...(rematch ? { status: "invited" } : scenario === "unjoined-recap" || shrunk ? { status: "settled", settledAt: new Date() } : { status: "live" }) };
    prisma.game.findFirst.mockResolvedValue(current);
    Object.assign(prisma.game, { findUnique: vi.fn().mockResolvedValue(current) });
    if (scenario === "rotation") {
      onTestFinished(() => { vi.unstubAllEnvs(); });
      const oldKeys = process.env.HOSTED_CONTACT_PRIVACY_KEYS!;
      vi.stubEnv("HOSTED_CONTACT_PRIVACY_KEYS", `${oldKeys},v99:${Buffer.alloc(32, 19).toString("base64url")}`);
      vi.stubEnv("HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION", "v99");
    }
    Object.assign(prisma, { hostedThreadContainer: { findUnique: vi.fn().mockResolvedValue({ participants: people.map(participantMemberId => ({ participantMemberId })) }) } });
    const roster = scenario === "extra" ? [...handles, "outsider@example.test"] : scenario === "missing" || shrunk ? handles.slice(0, 2) : handles;
    vi.spyOn(await import("@/src/lib/hosted-routing/assistant-notification-destination"), "readHostedThreadContainerLinqRouteAuthorities").mockImplementation(vi.fn().mockResolvedValue({ authorities: new Map([["member-1", { threadId: "chat-authorized-group", containerMemberId: "member-1", channel: "linq" }]]) }));
    vi.spyOn(await import("@/src/lib/hosted-onboarding/linq-client"), "getHostedLinqChatSummary").mockImplementation(async () => linqRoster({ isGroup: true, handlesComplete: scenario !== "provider-stale", handles: [
      { handle: "+15555550100", isMe: true, status: "active" }, ...roster.map(handle => ({ handle, isMe: false, status: "active" })),
    ] }));
    vi.spyOn(await import("@/src/lib/hosted-onboarding/linq-line-store"), "readHostedLinqIncomingLineState").mockImplementation(vi.fn().mockResolvedValue({ kind: "assignable" }));
    vi.spyOn(await import("@/src/lib/hosted-groups/participant-member"), "lookupHostedGroupParticipantMemberIdsByHandles").mockResolvedValue(new Map([...handles.map((handle, index) => [handle, scenario.startsWith("unjoined") && index === 2 ? null : people[index]] as const), ["outsider@example.test", "outsider"]]));
    const delivery = await vi.importActual<typeof import("@/src/lib/game/chat-delivery")>("@/src/lib/game/chat-delivery");
    mocks.readGameProposalDeliveryPlayers.mockImplementation(delivery.readGameProposalDeliveryPlayers);
    if (scenario === "added-after-prepare") {
      expect(await delivery.readGameProposalDeliveryPlayers("game-started:game", "member-1", "chat-authorized-group")).toBeTruthy();
      roster.push("outsider@example.test");
    }
    const eventId = rematch ? "game-rematch:game" : scenario === "unjoined-recap" || shrunk ? "game-recap:game" : "game-started:game";
    if (rematch && scenario !== "rematch-legacy") mocks.readHostedMailboxWakeByDedupeKey.mockResolvedValue({ notification: {
      responsePolicy: { kind: "require_game_rematch", gameId: "game", eventId, termsVersion: scenario === "rematch-stale" ? 1 : 2 },
    } });
    if (shrunk) {
      expect(await delivery.readGameProposalDeliveryPlayers(eventId, "member-1", "chat-authorized-group")).toBeTruthy();
      if (scenario === "outsider-after-shrink") roster.push("outsider@example.test");
    }
    const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ authorityCheckOnly: false, answeredMailboxItemIds: [], idempotencyKey: eventId, target: "chat-authorized-group", targetKind: "thread" }),
    }));
    if (["exact", "extra", "outside-join", "added-after-prepare", "outsider-after-shrink", "unjoined-started", "unjoined-recap", "rotation", "shrunk-recap", "rematch-current", "rematch-two-human"].includes(scenario)) {
      expect(response.status).toBe(200);
      expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
      if (rematch) await expect(response.json()).resolves.toMatchObject({ gameRematchAuthorityChecked: true });
    } else {
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    }
    expect(mocks.readGameProposalDeliveryPlayers).toHaveBeenCalledWith(eventId, "member-1", "chat-authorized-group");
  });

  it.each(["open", "legacy-deadline", "conceded", "restored", "retaken", "withdrawn", "settled", "void", "due", "other-audience", "unbound", "missing-event"])(
    "requires an open Prove it case at final provider claim in a quiet room: %s", async scenario => {
      const prisma = createPrismaStub({ threadRouteContainerMemberId: "member-1" });
      prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
      prisma.hostedMailboxItem.findFirst.mockResolvedValue(null);
      const now = new Date();
      const dayOne = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
      const entry = { id: "entry", memberId: "person-b", gameId: "game", dayIndex: 0, attempt: 1, kind: "photo", mediaKeys: [],
        receivedAt: now, withdrawnAt: ["withdrawn", "retaken"].includes(scenario) ? now : null, blurHash: null, incomplete: scenario === "conceded" };
      prisma.game.findMany.mockResolvedValue([{
        id: "game", createdBy: "person-a", maxPlayers: 2, status: ["settled", "void"].includes(scenario) ? scenario : "live",
        lengthDays: 7, chatContainerMemberId: scenario === "unbound" ? null : "member-1", inviteExpiresAt: null,
        startsOn: null, devClockOffsetMs: null, invitees: [],
        terms: { v: 1, versions: [{ n: 1, fromDay: 0, schedule: { count: 7 }, stakes: [] }] },
        players: ["person-a", "person-b"].map((memberId, seat) => ({ memberId, seat, leftAt: null, timeZone: "UTC",
          dayOne: new Date(`${scenario === "due" ? "2000-01-01" : dayOne}T00:00:00Z`) })),
      }]);
      prisma.gameEntry.findMany.mockResolvedValue(scenario === "retaken" ? [entry, { ...entry, id: "replacement", attempt: 2, withdrawnAt: null }] : [entry]);
      const idempotencyKey = "game-challenge:game:entry";
      prisma.$queryRaw.mockImplementation(async query => JSON.stringify(query).includes("FROM game_event challenge") && scenario !== "missing-event" ? [{
        id: 10n, gameId: "game", actor: "person-a", commandKey: idempotencyKey,
        payload: { v: 1, entryId: "entry", ...(scenario === "legacy-deadline" ? { deadlineAt: new Date(now.getTime() - 1).toISOString() } : {}) },
        concessionEventId: ["conceded", "restored"].includes(scenario) ? 11n : null,
      }] : []);
      mocks.readGameProposalDeliveryPlayers.mockResolvedValue(gameNoticeAudience(scenario === "other-audience" ? ["person-a", "outsider"] : ["person-a", "person-b", "bystander"]));
      mocks.getPrisma.mockReturnValue(prisma);
      const dispatch = () => postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ authorityCheckOnly: false,
          answeredMailboxItemIds: [], idempotencyKey, target: "chat-authorized-group", targetKind: "thread" }),
      }));
      const response = await dispatch();
      if (["open", "legacy-deadline"].includes(scenario)) {
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ providerDispatchClaimed: true });
        expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
        expect(prisma.hostedLinqDailyState.findFirst).not.toHaveBeenCalled();
        prisma.hostedLinqDelivery.findUnique.mockResolvedValue({ id: "delivery-1", status: "provider_dispatch_started", attemptedAt: now,
          acceptedAt: null, deliveredAt: null, failedAt: null, lastReceiptAt: null, messageLookupKey: null, phoneNumberLookupKey: null,
          retryAfterAt: null, skippedAt: null, source: "hosted_runtime_linq_delivery" });
        expect(await (await dispatch()).json()).toMatchObject({ providerDispatchClaimed: false });
        expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
      } else {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: "GAME_CHANGE_SUPERSEDED" } });
        expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["current", "recap", "regenerated-recap", "refusal", "cancelled", "replaced", "expired", "other-audience", "unrelated", "line-blocked", "inactive-runtime"])(
    "requires canonical game proposal authority before exempting an inactive group: %s",
    async (scenario) => {
      const prisma = createPrismaStub({ threadRouteContainerMemberId: "member-1", activeMemberAccess: scenario !== "inactive-runtime" });
      prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
      prisma.hostedMailboxItem.findFirst.mockResolvedValue(null);
      const proposal = { v: 1, id: scenario === "replaced" ? "replacement" : "proposal", proposedByMemberId: "person-a", expectedTermsVersion: 1,
        change: { kind: "edit", lengthDays: 14 }, effectiveFromDay: 0, startsOn: null, deliveryStatus: "queued" };
      const game = {
        id: "game", createdBy: "person-a", maxPlayers: 2, status: ["recap", "regenerated-recap"].includes(scenario) ? "settled" : "live", lengthDays: 7, inviteExpiresAt: null, startsOn: null,
        chatContainerMemberId: "member-1", devClockOffsetMs: null, invitees: [], events: [],
        pendingChange: ["cancelled", "refusal"].includes(scenario) ? null : proposal,
        terms: { v: 1, versions: [{ n: 1, fromDay: 0, schedule: { days: [0, 1, 2, 3, 4] }, stakes: [] }] },
        players: ["person-a", "person-b"].map((memberId, seat) => ({ memberId, seat, leftAt: null, timeZone: "UTC",
          dayOne: new Date(scenario === "expired" ? "2000-01-01T00:00:00Z" : Date.now() + 86_400_000) })),
      };
      prisma.game.findFirst.mockResolvedValue(game);
      // Proposal authority loads canonical state under the game lock; resolution notices read their recorded event.
      prisma.game.findMany.mockResolvedValue([game]);
      prisma.game.findUnique.mockResolvedValue(game);
      prisma.gameEvent.findUnique.mockResolvedValue(["recap", "regenerated-recap"].includes(scenario) ? null : { gameId: "game", type: "change_expired", payload: { proposalId: "proposal", reason: "A check-in arrived first." } });
      mocks.readGameProposalDeliveryPlayers.mockResolvedValue(gameNoticeAudience(scenario === "other-audience" ? ["person-a", "person-c"] : ["person-a", "person-b", "bystander"]));
      if (scenario === "line-blocked") {
        const line = await prisma.hostedLinqLine.findFirst();
        prisma.hostedLinqLine.findFirst.mockResolvedValue({ ...line, providerServiceStatus: "FLAGGED" });
      }
      mocks.getPrisma.mockReturnValue(prisma);
      const idempotencyKey = scenario === "regenerated-recap" ? "game-recap:game:synthetic_request" : scenario === "recap" ? "game-recap:game" : scenario === "unrelated" ? "assistant-outbox:scheduled" : scenario === "refusal" ? "game-change-expired:game:proposal" : "game-change:game:proposal";
      const dispatch = () => postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ authorityCheckOnly: false, answeredMailboxItemIds: [], idempotencyKey, target: "chat-authorized-group", targetKind: "thread" }),
      }));
      if (["recap", "regenerated-recap"].includes(scenario)) {
        // The queued pair text may quote app-only posts. A fresh expanded
        // audience must fail before claiming any provider dispatch.
        expect((await dispatch()).status).toBe(500);
        expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
        mocks.readGameProposalDeliveryPlayers.mockResolvedValue(gameNoticeAudience(["person-a", "person-b"]));
        prisma.game.findFirst.mockClear();
      }
      const response = await dispatch();
      if (scenario === "current" || scenario === "refusal" || ["recap", "regenerated-recap"].includes(scenario)) {
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ providerDispatchClaimed: true });
        expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
        expect(prisma.hostedLinqDailyState.findFirst).not.toHaveBeenCalled();
        if (["recap", "regenerated-recap"].includes(scenario)) {
          // No newest-game lookup: an already-live rematch cannot revoke this recap.
          expect(prisma.game.findFirst).toHaveBeenCalledTimes(1);
          expect(prisma.game.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
            id: "game", chatContainerMemberId: "member-1", status: "settled",
            OR: [{ maxPlayers: 10 }, { maxPlayers: 2, players: { none: { leftAt: { not: null } } } }],
          }) }));
        }
        if (scenario === "regenerated-recap") {
          expect(prisma.game.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
            events: { some: { commandKey: `${idempotencyKey}:accepted`, type: "recap_regeneration_accepted" } },
          }) }));
        }
        // The same canonical dispatch fence prevents a second provider send.
        prisma.hostedLinqDelivery.findUnique.mockResolvedValue({ id: "delivery-1", status: "provider_dispatch_started", attemptedAt: new Date(),
          acceptedAt: null, deliveredAt: null, failedAt: null, lastReceiptAt: null, messageLookupKey: null, phoneNumberLookupKey: null,
          retryAfterAt: null, skippedAt: null, source: "hosted_runtime_linq_delivery" });
        await expect((await dispatch()).json()).resolves.toMatchObject({ providerDispatchClaimed: false });
        expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
      } else {
        expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
        if (scenario === "unrelated" || scenario === "line-blocked") {
          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toMatchObject({ deliveryBlockCode: scenario === "unrelated" ? "automation_engagement_paused" : "line_flagged" });
        } else if (scenario === "inactive-runtime") {
          expect(response.status).toBe(403);
        } else {
          expect(response.status).toBe(409);
          await expect(response.json()).resolves.toMatchObject({ error: { code: "GAME_CHANGE_SUPERSEDED" } });
        }
      }
    },
  );

  it.each([true, false])("pauses dormant Linq outreach at authorityCheckOnly=%s without claiming a send", async (authorityCheckOnly) => {
    const prisma = createPrismaStub({ homeChatId: "chat-home" });
    prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
    prisma.hostedMailboxItem.findFirst.mockResolvedValue(null);
    mocks.getPrisma.mockReturnValue(prisma);
    const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ authorityCheckOnly, idempotencyKey: "assistant-outbox:scheduled", target: "chat-home", targetKind: "thread" }),
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ deliveryBlockCode: "automation_engagement_paused" });
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
  });

  it("keeps a current evening game notice subject to the dormant-room pause", async () => {
    const prisma = createPrismaStub({ threadRouteContainerMemberId: "member-1" });
    prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
    prisma.hostedMailboxItem.findFirst.mockResolvedValue(null);
    mocks.getPrisma.mockReturnValue(prisma);
    mocks.gameCurrentOverride = async () => true;
    const eventId = "game-evening:member-1:2030-03-04";
    mocks.readGameProposalDeliveryPlayers.mockResolvedValue({ memberIds: ["person-a", "person-b"], audience: undefined,
      policy: { kind: "game_evening_check_in", eventId, roomId: "member-1", date: "2030-03-04",
        expiresAt: new Date(Date.now() + 60_000).toISOString(), conversationLaneSeq: "0",
        batch: [{ gameId: "game", termsVersion: 1, memberIds: ["person-a"], dayIndex: 0 }] } });
    const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ authorityCheckOnly: false, idempotencyKey: eventId, target: "chat-authorized-group", targetKind: "thread" }),
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ deliveryBlockCode: "automation_engagement_paused" });
    expect(mocks.gameCurrentOverride).not.toBeNull();
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
  });

  it.each([true, false])("preserves an exact accepted reply with direct=%s without an inbound-day projection", async (threadIsDirect) => {
    const prisma = createPrismaStub({ homeChatId: "chat-home", ...(threadIsDirect ? {} : { threadRouteContainerMemberId: "member-1" }) });
    prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
    mockPersistedLinqInbound({
      chatId: "chat-home", dedupeKey: "linq:message:reply-source", mailboxItemId: "mailbox-reply",
      messageId: "reply-source", occurredAt: new Date().toISOString(), prisma, threadIsDirect,
    });
    mocks.getPrisma.mockReturnValue(prisma);
    const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ authorityCheckOnly: true, answeredMailboxItemIds: ["mailbox-reply"], replyToMessageId: "reply-source", target: "chat-home", targetKind: "thread" }),
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).deliveryBlockCode).toBeUndefined();
    if (threadIsDirect) expect(prisma.hostedLinqDailyState.findFirst).not.toHaveBeenCalled();
  });

  it.each(["sms", "rcs"])("does not apply the iMessage inactivity pause to known %s delivery", async (service) => {
    const prisma = createPrismaStub({ homeChatId: "chat-home" });
    const health = await prisma.hostedLinqChatHealth.findFirst();
    prisma.hostedLinqChatHealth.findFirst.mockResolvedValue({ ...health, service });
    prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
    mocks.getPrisma.mockReturnValue(prisma);
    const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ authorityCheckOnly: false, idempotencyKey: "assistant-outbox:other-service", target: "chat-home", targetKind: "thread" }),
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ providerDispatchClaimed: true });
    expect(prisma.hostedLinqDailyState.findFirst).not.toHaveBeenCalled();
    expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
  });

  it("retains accepted cross-channel engagement as qualifying evidence for Linq outreach", async () => {
    const prisma = createPrismaStub({ homeChatId: "chat-home" });
    prisma.hostedLinqDailyState.findFirst.mockResolvedValue(null);
    prisma.hostedMailboxItem.findFirst.mockResolvedValue({ id: "qualifying-interaction" });
    mocks.getPrisma.mockReturnValue(prisma);
    const response = await postHostedLinqEgressEngagement(new Request("https://internal.example.test/engagement", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ authorityCheckOnly: true, target: "chat-home", targetKind: "thread" }),
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).deliveryBlockCode).toBeUndefined();
    expect(prisma.hostedMailboxItem.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: "member-1", createdAt: { gte: expect.any(Date) } }),
    }));
  });

  it("checks route authority without claiming provider dispatch", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-home",
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: true,
          idempotencyKey: "assistant-outbox:authority-only",
          target: "chat-home",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    const responseBody = await response.json();
    expect(responseBody).toMatchObject({
      ok: true,
      resolvedRoute: {
        target: "chat-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });
    expect(responseBody).not.toHaveProperty("threadIsDirect");
    expect(prisma.hostedLinqDelivery.create).not.toHaveBeenCalled();
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedLinqDelivery.updateMany).not.toHaveBeenCalled();
  });

  it("returns direct audience authority with a current home-route override", async () => {
    const homeLinePhone = "+15550100099";
    const memberPhone = "+15550100001";
    const memberPhoneLookupKey = createRequiredPhoneLookupKey(memberPhone);
    if (!memberPhoneLookupKey) {
      throw new Error("Expected a member phone lookup key.");
    }
    const expectedRoute = resolveHostedMemberAssistantNotificationRoute({
      linqChatId: "chat-current-home",
      memberId: "member-1",
      messaging: resolveHostedMemberMessagingState({
        identity: { phoneLookupKey: memberPhoneLookupKey },
        routing: { linqChatId: "chat-current-home" },
      }),
    });
    if (!expectedRoute?.threadId) {
      throw new Error("Expected a canonical direct conversation locator.");
    }
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
      homeLinePhone,
      identityPhone: memberPhone,
    });
    mocks.readHostedMemberRoutingPrivateState.mockResolvedValueOnce({
      linqChatId: "chat-current-home",
      linqRecipientPhone: homeLinePhone,
      pendingLinqChatId: null,
      pendingLinqParticipantContact: null,
      pendingLinqRecipientPhone: null,
      telegramThreadId: null,
      telegramUserId: null,
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: true,
          homeRouteFallbackAllowed: true,
          target: "chat-stale-home",
          targetKind: "explicit",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      resolvedRoute: {
        conversationThreadId: expectedRoute.threadId,
        directRecipientPhoneNumber: memberPhone,
        fromPhoneNumber: homeLinePhone,
        target: "chat-current-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    expect(mocks.readHostedMemberRoutingPrivateState).toHaveBeenCalledTimes(1);
  });

  it("fails closed before provider dispatch when the resolved route changed after preflight", async () => {
    captureRouteAuthorityLogs();
    const homeLinePhone = "+15550100099";
    const memberPhone = "+15550100001";
    const memberPhoneLookupKey = createRequiredPhoneLookupKey(memberPhone);
    if (!memberPhoneLookupKey) {
      throw new Error("Expected a member phone lookup key.");
    }
    const expectedRoute = resolveHostedMemberAssistantNotificationRoute({
      linqChatId: "chat-home",
      memberId: "member-1",
      messaging: resolveHostedMemberMessagingState({
        identity: { phoneLookupKey: memberPhoneLookupKey },
        routing: { linqChatId: "chat-home" },
      }),
    });
    if (!expectedRoute?.threadId) {
      throw new Error("Expected a canonical direct conversation locator.");
    }
    const prisma = createPrismaStub({
      homeChatId: "chat-home",
      homeLinePhone,
      identityPhone: memberPhone,
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: false,
          expectedResolvedRoute: {
            conversationThreadId: expectedRoute.threadId,
            directRecipientPhoneNumber: "+15550100999",
            fromPhoneNumber: homeLinePhone,
            target: "chat-home",
            targetKind: "thread",
            threadIsDirect: true,
          },
          idempotencyKey: "assistant-outbox:route-changed",
          target: "chat-home",
          targetKind: "thread",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_LINQ_EGRESS_RESOLVED_ROUTE_MISMATCH",
      },
    });
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedLinqLine.findFirst).not.toHaveBeenCalled();
    expect(mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx)
      .not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith("Hosted onboarding route failed.", expect.not.objectContaining({
      linqRouteAuthorityMismatchReason: expect.anything(),
    }));
    expect(console.error).not.toHaveBeenCalled();
  });

  it("returns recovery posture for an at-risk existing chat without claiming dispatch", async () => {
    const prisma = createPrismaStub({ homeChatId: "chat-home" });
    prisma.hostedLinqChatHealth.findFirst.mockResolvedValueOnce({
      linqChatLookupKey: createRequiredLinqChatLookupKey("chat-home"),
      phoneNumberLookupKey: "line-health",
      providerObservedAt: new Date("2026-07-29T16:00:00.000Z"),
      providerStatus: "AT_RISK",
      providerUpdatedAt: new Date("2026-07-29T15:59:00.000Z"),
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: true,
          target: "chat-home",
          targetKind: "thread",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      deliveryPosture: "recover",
      ok: true,
      resolvedRoute: {
        target: "chat-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
  });

  it("returns a typed block before the existing provider-dispatch claim", async () => {
    const prisma = createPrismaStub({ homeChatId: "chat-home" });
    prisma.hostedLinqChatHealth.findFirst.mockResolvedValueOnce({
      linqChatLookupKey: createRequiredLinqChatLookupKey("chat-home"),
      phoneNumberLookupKey: "line-health",
      providerObservedAt: new Date("2026-07-29T16:00:00.000Z"),
      providerStatus: "OPTED_OUT",
      providerUpdatedAt: new Date("2026-07-29T15:59:00.000Z"),
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: false,
          idempotencyKey: "assistant-outbox:health-block",
          target: "chat-home",
          targetKind: "thread",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      deliveryBlockCode: "chat_opted_out",
      ok: true,
      resolvedRoute: {
        target: "chat-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    expect(mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx)
      .not.toHaveBeenCalled();
  });

  describe("health win dispatch", () => {
    const memberId = "member-1", day = "2032-05-08";
    const { base } = healthWinTextKeys(memberId, day);
    const at = new Date(`${day}T10:15:00Z`);
    function prepare() {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(at);
      vi.stubEnv("MURPH_GAME_ENABLED", "true");
      const authority = vi.spyOn(winAuthority, "assertBrowserVaultMemberAuthority").mockResolvedValue(undefined);
      onTestFinished(() => { vi.useRealTimers(); vi.unstubAllEnvs(); authority.mockRestore(); });
      const prisma = createPrismaStub({ homeChatId: "chat-home" });
      const startedAt = new Date(`${day}T10:02:00Z`);
      prisma.hostedMailboxItem.findUnique.mockResolvedValue({ expiresAt: new Date(`${day}T13:30:00Z`), occurredAt: startedAt });
      prisma.$queryRaw.mockResolvedValue([{ baselineAt: new Date("2032-05-06"), lastEvaluatedDay: day,
        lastPresentedAt: new Date("2032-05-07"), seenVersion: readHealthWinIdentities(memberId, [], day)!.version }]);
      mocks.getPrisma.mockReturnValue(prisma);
      return { prisma, authority, startedAt };
    }
    const send = (key: string, authorityCheckOnly = false) => postHostedLinqEgressEngagement(routeAuthorityRequest({
      authorityCheckOnly, target: "chat-home", idempotencyKey: key,
    }));
    it.each(["", ":link", ":fallback", ":link:fallback", ":bubble:0:link:fallback"])("admits a current provider request with suffix %s", async suffix => {
      const { prisma } = prepare();
      await setService(prisma, "iMessage");
      const response = await send(base + suffix);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, providerDispatchClaimed: true });
    });
    async function setService(prisma: ReturnType<typeof createPrismaStub>, service: string | null, isGroup = false) {
      const health = await prisma.hostedLinqChatHealth.findFirst();
      prisma.hostedLinqChatHealth.findFirst.mockResolvedValue({ ...health, service, isGroup });
    }
    it.each(["group thread", "flag removed", "consent withdrawn", "dormant", "window ended", "next day", "new time zone", "post", "presentation", "SMS", "RCS", "unknown service"])("rejects queued text and link fallback after %s", async change => {
      const { prisma, authority, startedAt } = prepare();
      let service: string | null = "iMessage";
      switch (change) {
        case "flag removed": vi.stubEnv("MURPH_GAME_ENABLED", "false"); break;
        case "consent withdrawn": authority.mockRejectedValue(hostedOnboardingError({ code: "CONSENT_REQUIRED", message: "Consent required.", httpStatus: 403 })); break;
        case "dormant": prisma.hostedMember.findUnique.mockResolvedValue({ runtimeDormantAt: at }); break;
        case "window ended": vi.setSystemTime(new Date(`${day}T13:30:00Z`)); break;
        case "next day": vi.setSystemTime(new Date("2032-05-09T10:15:00Z")); break;
        case "new time zone": prisma.gameProfile.findUnique.mockResolvedValue({ timeZone: "America/Los_Angeles" }); break;
        case "post": prisma.healthPost.findFirst.mockResolvedValue({ id: "synthetic-post" }); break;
        case "presentation": prisma.$queryRaw.mockResolvedValue([{ baselineAt: at, lastEvaluatedDay: day,
          lastPresentedAt: startedAt, seenVersion: readHealthWinIdentities(memberId, [], day)!.version }]); break;
        case "SMS": case "RCS": service = change; break;
        case "unknown service": service = null; break;
      }
      await setService(prisma, service, change === "group thread");
      for (const key of [base, `${base}:link`, `${base}:link:fallback`]) {
        const response = await send(key);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: "HEALTH_WIN_TEXT_SUPERSEDED", retryable: false } });
      }
      expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    });
  });

  it.each([
    { expectedStatus: 200, recovered: false, reminderAfterDays: undefined },
    { expectedStatus: 409, recovered: true, reminderAfterDays: undefined },
    { expectedStatus: 409, recovered: false, reminderAfterDays: 30 },
    { expectedStatus: 409, recovered: false, reminderAfterDays: null },
  ].flatMap((scenario) => ["garmin", "apple_health_kit", "whoop_v2"].map((sourceProviderSlug) => ({
    ...scenario, sourceProviderSlug,
  }))))(
    "revalidates a queued $sourceProviderSlug silence episode at provider entry (recovered=$recovered, wait=$reminderAfterDays)",
    async ({ expectedStatus, recovered, reminderAfterDays, sourceProviderSlug }) => {
      const sourceId = "dcs_abcdefghijklmnop";
      const originalLastDataAt = new Date(
        Date.now() - 6 * 24 * 60 * 60_000,
      ).toISOString();
      const notificationKey = buildHostedSourceDeliveryStallNoticeKey({
        connectionId: "connection-1",
        lastDataAt: originalLastDataAt,
        lifecycleEpoch: 1,
        sourceId,
        sourceInstanceKey: `junction:${sourceProviderSlug}`,
        sourceProviderSlug,
      });
      const prisma = createPrismaStub({ homeChatId: "chat-home" });
      prisma.$queryRaw.mockResolvedValue([{ id: sourceId }]);
      prisma.deviceConnectionSource.findUnique.mockResolvedValue({
        connection: { status: "active", userId: "member-1" },
        connectionId: "connection-1",
        id: sourceId,
        lastDataAt: new Date(
          recovered ? new Date().toISOString() : originalLastDataAt,
        ),
        lifecycleEpoch: 1,
        sourceInstanceKey: `junction:${sourceProviderSlug}`,
        sourceProviderSlug,
        status: sourceProviderSlug === "whoop_v2" ? "error" : "connected",
        lastErrorCode: sourceProviderSlug === "whoop_v2" ? "TOKEN_REFRESH_FAILED" : null,
      });
      prisma.deviceSourceNoDataOutreachPreference.findUnique.mockResolvedValue(
        reminderAfterDays === undefined ? null : { reminderAfterDays },
      );
      mockPersistedLinqInbound({
        chatId: "chat-home",
        dedupeKey: "linq-event-wearable-recovery",
        mailboxItemId: "mailbox-wearable-recovery",
        messageId: "linq-message-wearable-recovery",
        occurredAt: new Date().toISOString(),
        prisma,
        threadIsDirect: true,
      });
      mocks.getPrisma.mockReturnValue(prisma);

      const response = await postHostedLinqEgressEngagement(
        new Request("https://internal.example.test/engagement", {
          body: JSON.stringify({
            authorityCheckOnly: false,
            idempotencyKey: notificationKey,
            target: "chat-home",
            targetKind: "thread",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );

      expect(response.status).toBe(expectedStatus);
      if (expectedStatus === 409) {
        await expect(response.json()).resolves.toMatchObject({
          error: {
            code: "HOSTED_DEVICE_DELIVERY_STALL_EPISODE_SUPERSEDED",
            retryable: false,
          },
        });
        expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
      } else {
        await expect(response.json()).resolves.toMatchObject({
          ok: true,
          providerDispatchClaimed: true,
        });
        expect(prisma.hostedLinqDelivery.createMany).toHaveBeenCalledOnce();
      }
    },
  );

  it("uses the persisted direct-route line when chat attribution and sender are absent", async () => {
    const homeLinePhone = "+15550100009";
    const homeLineLookupKey = createRequiredPhoneLookupKey(homeLinePhone);
    const prisma = createPrismaStub({
      homeChatId: "chat-home",
      homeLinePhone,
    });
    prisma.hostedLinqChatHealth.findFirst.mockResolvedValueOnce({
      linqChatLookupKey: createRequiredLinqChatLookupKey("chat-home"),
      phoneNumberLookupKey: null,
      providerObservedAt: new Date("2026-07-29T16:00:00.000Z"),
      providerStatus: "HEALTHY",
      providerUpdatedAt: new Date("2026-07-29T15:59:00.000Z"),
    });
    prisma.hostedLinqLine.findFirst.mockResolvedValueOnce({
      egressPolicy: "enabled",
      healthStatus: "healthy",
      phoneNumberLookupKey: homeLineLookupKey,
      providerReputationStatus: "HEALTHY",
      providerServiceStatus: "FLAGGED",
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: false,
          idempotencyKey: "assistant-outbox:route-line-health-block",
          target: "chat-home",
          targetKind: "thread",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      deliveryBlockCode: "line_flagged",
      ok: true,
      resolvedRoute: {
        target: "chat-home",
        targetKind: "thread",
        threadIsDirect: true,
      },
    });
    expect(prisma.hostedLinqLine.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          phoneNumberLookupKey: { in: [homeLineLookupKey] },
        },
      }),
    );
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
  });

  it("reports an already-active provider claim without erasing its state", async () => {
    const warn = vi.spyOn(console, "warn");
    const error = vi.spyOn(console, "error");
    onTestFinished(() => {
      warn.mockRestore();
      error.mockRestore();
    });
    const attemptedAt = new Date("2026-06-01T12:00:00.000Z");
    const prisma = createPrismaStub({
      homeChatId: "chat-home",
    });
    prisma.hostedLinqDelivery.findUnique.mockResolvedValueOnce({
      acceptedAt: null,
      attemptedAt,
      deliveredAt: null,
      failedAt: null,
      id: "delivery-active",
      lastReceiptAt: null,
      messageLookupKey: null,
      phoneNumberLookupKey: null,
      retryAfterAt: null,
      skippedAt: null,
      source: "hosted_runtime_linq_delivery",
      status: "provider_dispatch_started",
    });
    prisma.hostedLinqDelivery.updateMany.mockResolvedValueOnce({ count: 0 });
    mocks.getPrisma.mockReturnValue(prisma);

    const response = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: false,
          idempotencyKey: "assistant-outbox:intent-active",
          target: "chat-home",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      providerDispatchClaimed: false,
      resolvedRoute: {
        target: "chat-home",
        targetKind: "thread",
      },
    });
    expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("revalidates a home-route override when that resolved chat becomes a group route", async () => {
    const prisma = createPrismaStub({
      homeChatId: "chat-current-home",
    });
    prisma.hostedThreadRoute.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([buildHostedLinqRouteRow("member-container")]);
    mocks.readHostedMemberRoutingPrivateState.mockResolvedValueOnce({
      linqChatId: "chat-current-home",
      linqRecipientPhone: null,
      pendingLinqChatId: null,
      pendingLinqParticipantContact: null,
      pendingLinqRecipientPhone: null,
      telegramThreadId: null,
      telegramUserId: null,
    });
    mocks.getPrisma.mockReturnValue(prisma);

    const preflightResponse = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: true,
          homeRouteFallbackAllowed: true,
          target: "chat-stale-home",
          targetKind: "explicit",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(preflightResponse.status).toBe(200);
    const preflight = await preflightResponse.json() as {
      resolvedRoute: Record<string, unknown>;
    };
    expect(preflight).toMatchObject({
      resolvedRoute: {
        target: "chat-current-home",
        targetKind: "thread",
      },
    });

    const providerEntryResponse = await postHostedLinqEgressEngagement(
      new Request("https://internal.example.test/engagement", {
        body: JSON.stringify({
          authorityCheckOnly: false,
          expectedResolvedRoute: preflight.resolvedRoute,
          idempotencyKey: "assistant-outbox:intent-group-takeover",
          target: "chat-current-home",
          targetKind: "thread",
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );

    expect(providerEntryResponse.status).toBe(403);
    await expect(providerEntryResponse.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      },
    });
    expect(prisma.hostedThreadRoute.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.hostedLinqDelivery.create).not.toHaveBeenCalled();
  });
});

async function expectRouteAuthorityMismatchResponse(
  response: Response,
  reason: HostedLinqRouteAuthorityMismatchReason,
  prisma: ReturnType<typeof createPrismaStub>,
): Promise<void> {
  const code = "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH";
  const message = "Linq egress target does not match the runtime user's Linq route.";
  expect(response.status).toBe(403);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  await expect(response.text()).resolves.toBe(JSON.stringify({ error: { code, message, retryable: false } }));
  expect(console.warn).toHaveBeenCalledOnce();
  expect(console.warn).toHaveBeenCalledWith("Hosted onboarding route failed.", {
    errorType: "HostedOnboardingError", errorMessage: message, errorCode: code,
    internalMessage: "Hosted onboarding route failed unexpectedly.", requestMethod: "POST",
    errorResponseCode: code, errorResponseStatus: 403, errorResponseRetryable: false,
    linqRouteAuthorityMismatchReason: reason,
  });
  expect(console.error).not.toHaveBeenCalled();
  expect(mocks.requireHostedCloudflareCallbackRequest).toHaveBeenCalledOnce();
  expect(prisma.hostedLinqChatHealth.findFirst).not.toHaveBeenCalled();
  expect(prisma.hostedLinqLine.findFirst).not.toHaveBeenCalled();
  expect(mocks.assertHostedAssistantAskCompletionDeliveryAuthorityTx).not.toHaveBeenCalled();
  expect(prisma.hostedLinqDelivery.create).not.toHaveBeenCalled();
  expect(prisma.hostedLinqDelivery.createMany).not.toHaveBeenCalled();
  expect(prisma.hostedLinqDelivery.updateMany).not.toHaveBeenCalled();
  expect(prisma.hostedLinqLine.update).not.toHaveBeenCalled();
  expect(prisma.hostedLinqLine.upsert).not.toHaveBeenCalled();
  expect(prisma.$executeRaw).not.toHaveBeenCalled();
}

function stubTypingCoverageEnv(flag: "on" | "off"): void {
  vi.stubEnv("HOSTED_LINQ_ACK_REACTIONS", flag);
  vi.stubEnv("HOSTED_LINQ_ACK_REACTION_OPENAI_API_KEY", "test-key");
  delete (globalThis as { __murphHostedOnboardingEnv?: unknown }).__murphHostedOnboardingEnv;
}

function captureRouteAuthorityLogs(): void {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { warn.mockRestore(); error.mockRestore(); });
}

function routeAuthorityRequest(body: Record<string, unknown>): Request {
  return new Request("https://internal.example.test/engagement", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ authorityCheckOnly: false, idempotencyKey: "assistant-outbox:route-authority", targetKind: "thread", ...body }),
  });
}

function gameNoticeAudience(memberIds: string[]): import("@/src/lib/game/chat-membership").GameChatAudience {
  return { memberIds, contacts: [], resolvedContacts: [], keys: { candidates: [], current: null }, threadId: "chat-authorized-group" };
}

function createPrismaStub(input: {
  activeMemberAccess?: boolean;
  homeChatId?: string;
  homeLinePhone?: string;
  homeParticipantContactKind?: "email" | "phone" | null;
  homeParticipantContactLookupKey?: string | null;
  identityPhone?: string;
  pendingChatId?: string;
  pendingLinePhone?: string;
  pendingParticipantContact?: string;
  pendingParticipantContactKind?: "email" | "phone" | null;
  pendingParticipantContactLookupKey?: string | null;
  threadRouteAccountLookupKey?: string;
  threadRouteContainerMemberId?: string;
}) {
  const identityPhone = input.identityPhone ?? "+15550100001";
  const homeParticipantContactKind =
    input.homeParticipantContactKind === undefined
      ? input.homeChatId ? "phone" : null
      : input.homeParticipantContactKind;
  const homeParticipantContactLookupKey =
    input.homeParticipantContactLookupKey === undefined
      ? homeParticipantContactKind === "phone"
        ? createRequiredPhoneLookupKey(identityPhone)
        : null
      : input.homeParticipantContactLookupKey;
  const pendingParticipantContact =
    input.pendingParticipantContact ?? identityPhone;
  const pendingParticipantContactKind =
    input.pendingParticipantContactKind === undefined
      ? input.pendingChatId ? "phone" : null
      : input.pendingParticipantContactKind;
  const pendingParticipantContactLookupKey =
    input.pendingParticipantContactLookupKey === undefined
      ? pendingParticipantContactKind === "phone"
        ? createRequiredPhoneLookupKey(pendingParticipantContact)
        : null
      : input.pendingParticipantContactLookupKey;
  const defaultLinePhone = "+15550002";
  const defaultLineLookupKey = createRequiredPhoneLookupKey(defaultLinePhone);
  const prisma = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([]),
    game: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn().mockResolvedValue(null) },
    gameProfile: { findUnique: vi.fn().mockResolvedValue({ timeZone: "UTC" }) },
    healthPost: { findFirst: vi.fn().mockResolvedValue(null) },
    gameEntry: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    gameEvent: { findUnique: vi.fn().mockResolvedValue(null) },
    gameReport: { findMany: vi.fn().mockResolvedValue([]) },
    gameBlock: { findFirst: vi.fn().mockResolvedValue(null) },
    deviceConnectionSource: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    deviceSourceNoDataOutreachPreference: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    hostedLinqDailyState: {
      findFirst: vi.fn().mockResolvedValue({ memberId: "member-1" }),
    },
    hostedMember: {
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(input.activeMemberAccess === false
        ? null
        : {
            accountGroupMemberships: [],
            billingStatus: "active",
            runtimeDormantAt: null,
            suspendedAt: null,
            threadContainer: null,
          }),
    },
    hostedMemberIdentity: {
      findUnique: vi.fn().mockResolvedValue({
        memberId: "member-1",
        phoneLookupKey: createRequiredPhoneLookupKey(identityPhone),
        phoneNumberEncrypted: encodeTestEncryptedValue(identityPhone),
      }),
    },
    hostedMemberRouting: {
      findUnique: vi.fn().mockResolvedValue({
        linqChatIdEncrypted: encodeTestEncryptedValue(input.homeChatId),
        linqChatLookupKey: createRequiredLinqChatLookupKey(input.homeChatId),
        linqParticipantContactKind: homeParticipantContactKind,
        linqParticipantContactLookupKey: homeParticipantContactLookupKey,
        linqRecipientPhoneEncrypted:
          encodeTestEncryptedValue(input.homeLinePhone),
        linqRecipientPhoneLookupKey:
          createRequiredPhoneLookupKey(input.homeLinePhone),
        memberId: "member-1",
        pendingLinqChatIdEncrypted:
          encodeTestEncryptedValue(input.pendingChatId),
        pendingLinqChatLookupKey:
          createRequiredLinqChatLookupKey(input.pendingChatId),
        pendingLinqParticipantContactEncrypted: input.pendingChatId
          ? encodeTestEncryptedValue(pendingParticipantContact)
          : null,
        pendingLinqParticipantContactKind: pendingParticipantContactKind,
        pendingLinqParticipantContactLookupKey:
          pendingParticipantContactLookupKey,
        pendingLinqRecipientPhoneEncrypted:
          encodeTestEncryptedValue(input.pendingLinePhone),
        pendingLinqRecipientPhoneLookupKey:
          createRequiredPhoneLookupKey(input.pendingLinePhone),
        telegramUserIdEncrypted: null,
      }),
    },
    hostedMailboxItem: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    hostedMailboxPayload: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    hostedLinqGroupLineMove: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
    hostedThreadContainer: { findUnique: vi.fn().mockResolvedValue(null) },
    hostedThreadRoute: {
      findMany: vi.fn().mockResolvedValue(input.threadRouteContainerMemberId
        ? [buildHostedLinqRouteRow(
            input.threadRouteContainerMemberId,
            input.threadRouteAccountLookupKey,
          )]
        : []),
    },
    hostedLinqChatHealth: {
      findFirst: vi.fn().mockResolvedValue({
        linqChatLookupKey: "chat-default",
        phoneNumberLookupKey: defaultLineLookupKey,
        providerObservedAt: new Date("2026-07-29T16:00:00.000Z"),
        service: null as string | null,
        providerStatus: "HEALTHY",
        providerUpdatedAt: new Date("2026-07-29T15:59:00.000Z"),
      }),
    },
    hostedLinqDelivery: {
      create: vi.fn().mockResolvedValue({ id: "delivery-1" }),
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    hostedLinqLine: {
      findFirst: vi.fn().mockResolvedValue({
        egressPolicy: "enabled",
        healthStatus: "healthy",
        phoneNumberLookupKey: defaultLineLookupKey,
        providerReputationStatus: "HEALTHY",
        providerServiceStatus: "ACTIVE",
      }),
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(async ({ where }: {
        where: { phoneNumberLookupKey: string };
      }) => {
        const phoneNumber = where.phoneNumberLookupKey === defaultLineLookupKey
          ? defaultLinePhone
          : where.phoneNumberLookupKey
              === createRequiredPhoneLookupKey(input.homeLinePhone)
            ? input.homeLinePhone ?? null
            : where.phoneNumberLookupKey
                === createRequiredPhoneLookupKey(input.pendingLinePhone)
              ? input.pendingLinePhone ?? null
              : null;
        return phoneNumber
          ? {
              phoneNumberEncrypted: encodeTestEncryptedValue(phoneNumber),
              providerInventoryConfirmedAt: new Date(),
              providerPhoneNumberId: `provider:${where.phoneNumberLookupKey}`,
            }
          : null;
      }),
      update: vi.fn(async ({ where }: {
        where: { phoneNumberLookupKey: string };
      }) => ({ phoneNumberLookupKey: where.phoneNumberLookupKey })),
      upsert: vi.fn(async ({ create }: {
        create: { phoneNumberLookupKey: string };
      }) => ({ phoneNumberLookupKey: create.phoneNumberLookupKey })),
    },
  };
  const transaction = vi.fn(async (
    operation: (tx: typeof prisma) => Promise<unknown>,
  ) => operation(prisma));

  return {
    ...prisma,
    $transaction: transaction,
  };
}

function mockPersistedLinqInbound(input: {
  chatId: string;
  dedupeKey: string;
  mailboxItemId: string;
  messageId: string;
  occurredAt: string;
  prisma: ReturnType<typeof createPrismaStub>;
  threadIsDirect: boolean | null;
  userId?: string;
}) {
  const userId = input.userId ?? "member-1";
  input.prisma.hostedMailboxItem.findMany.mockResolvedValue([
    buildPersistedLinqMailboxItem({
      dedupeKey: input.dedupeKey,
      mailboxItemId: input.mailboxItemId,
      occurredAt: input.occurredAt,
      userId,
    }),
  ]);
  mocks.decodeHostedMailboxStoredPayload.mockResolvedValue({
    eventId: input.dedupeKey,
    kind: "conversation.message",
    message: {
      channel: "linq",
      contactKind: "phone",
      contactLookupKey: "hbidx:phone:v1:contact",
      linqMessage: {
        chatId: input.chatId,
        from: "+15550100001",
        isFromMe: false,
        messageId: input.messageId,
        parts: [{ type: "text", value: "hello" }],
        threadIsDirect: input.threadIsDirect,
      },
      ...(input.threadIsDirect === false
        ? {
            routeAuthority: {
              channel: "linq",
              containerMemberId: userId,
              threadId: input.chatId,
            },
          }
        : {}),
    },
    occurredAt: input.occurredAt,
    userId,
  });
}

function buildPersistedLinqMailboxItem(input: {
  dedupeKey: string;
  mailboxItemId: string;
  occurredAt: string;
  payloadRef?: string | null;
  userId?: string;
}) {
  return {
    createdAt: new Date(input.occurredAt),
    dedupeKey: input.dedupeKey,
    expiresAt: null,
    id: input.mailboxItemId,
    kind: "conversation.message",
    lane: "conversation",
    laneSeq: 1n,
    occurredAt: new Date(input.occurredAt),
    payloadInlineCiphertext: input.payloadRef
      ? null
      : "encrypted-mailbox-payload",
    payloadRef: input.payloadRef ?? null,
    payloadSchema: "murph.hosted-mailbox-item-payload.v1",
    userId: input.userId ?? "member-1",
  };
}

function buildHostedLinqRouteRow(
  containerMemberId: string,
  accountLookupKey?: string,
) {
  const routeTimestamp = new Date("2026-06-01T00:00:00.000Z");
  return {
    ...(accountLookupKey ? { accountLookupKey } : {}),
    channel: "linq",
    container: {
      member: {
        billingStatus: "inactive",
        createdAt: routeTimestamp,
        id: containerMemberId,
        suspendedAt: null,
        updatedAt: routeTimestamp,
      },
      owner: {
        accountGroupMemberships: [],
        billingStatus: "active",
        createdAt: routeTimestamp,
        id: "owner-1",
        suspendedAt: null,
        updatedAt: routeTimestamp,
      },
    },
    containerMemberId,
  };
}

function encodeTestEncryptedValue(
  value: string | null | undefined,
): string | null {
  return value ? `test-encrypted:${value}` : null;
}

function decodeTestEncryptedValue(
  value: string | null | undefined,
): string | null {
  return value?.startsWith("test-encrypted:")
    ? value.slice("test-encrypted:".length)
    : null;
}

function asRuntimeEngagementPrisma(
  prisma: ReturnType<typeof createPrismaStub>,
): Parameters<typeof assertHostedLinqRecentInboundEngagementForRuntime>[0]["prisma"] {
  return prisma as never;
}

function createRequiredPhoneLookupKey(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  const lookupKey = createHostedPhoneLookupKey(value);
  if (!lookupKey) {
    throw new Error("Expected phone lookup key.");
  }
  return lookupKey;
}

function createRequiredLinqChatLookupKey(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  const lookupKey = createHostedLinqChatLookupKey(value);
  if (!lookupKey) {
    throw new Error("Expected Linq chat lookup key.");
  }
  return lookupKey;
}
