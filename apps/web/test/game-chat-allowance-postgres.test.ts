import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import type { AssistantUsageRecord } from "@murphai/hosted-execution/assistant-usage";
import { describe, expect, it, vi } from "vitest";
import { readGameChatFundingRooms } from "@/src/lib/game/chat-access";
import { claimHostedRuntime, retireHostedRuntime, releaseHostedRuntimeAfterRetirement } from "@/src/lib/hosted-execution/runtime-owner";
import { readGameChatAllowanceBorrowers, readStrictHostedMemberAccess } from "@/src/lib/hosted-onboarding/member-access";
import { readHostedAiUsageGate, resolveHostedAiUsageGate } from "@/src/lib/hosted-execution/usage-allowance";
import { recordHostedAiUsageRecordsAndSendLimitNotices } from "@/src/lib/hosted-execution/usage";
import { appendHostedUsageCreditGrantTx } from "@/src/lib/hosted-execution/usage-credit-grant";
import { lockHostedUsageCreditBeneficiaryTx } from "@/src/lib/hosted-execution/usage-credit-ledger";
import { setHostedSecureBoxStringTestCodecForTests } from "@/src/lib/hosted-crypto/secure-box";
import {
  HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
  reconcileHostedUsageReferralRewardAfterCommit,
} from "@/src/lib/hosted-growth/usage-referral";
import { HOSTED_USAGE_REFERRAL_POLICY_VERSION } from "@/src/lib/hosted-growth/usage-referral-policy";
import { createHostedExternalThreadIdentityLookupKey, createHostedExternalThreadLookupKey } from "@/src/lib/hosted-onboarding/contact-privacy";
import { signalHostedAllowanceRuntimeRecheck } from "@/src/lib/hosted-orchestration/signal-runtime";
import { buildHostedThreadDeliveryRoute, sealHostedThreadDeliveryRoute } from "@/src/lib/hosted-routing/thread-delivery-route";
import type { HostedRuntimeTemporalSignalClient } from "@/src/lib/hosted-orchestration/temporal-client";

// Code that signals without a client argument gets this one; null means Temporal is not configured.
const temporal = vi.hoisted(() => ({ client: null as HostedRuntimeTemporalSignalClient | null }));
vi.mock("@/src/lib/hosted-orchestration/temporal-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/src/lib/hosted-orchestration/temporal-client")>(),
  readHostedRuntimeTemporalSignalClientIfConfigured: async () => temporal.client,
}));

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
const databaseUrl = process.env.DATABASE_URL ?? "";
if (enabled) {
  const url = new URL(databaseUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.searchParams.has("host") || !url.pathname.startsWith("/murph_test")) {
    throw new Error("Game allowance proof requires a loopback murph_test database.");
  }
}

describe.skipIf(!enabled)("shared game allowance PostgreSQL", () => {
  it("charges concurrent rooms once to their frozen primary even after the game ends, and preserves later paid room funding", async () => {
    vi.stubEnv("MURPH_GAME_ENABLED", "true");
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    const suffix = randomUUID();
    const [primary, alternate, first, second] = ["primary", "alternate", "first", "second"].map(role => `funding_${role}_${suffix}`);
    const ids = [primary, alternate, first, second];
    const gameId = `funding_game_${suffix}`;
    const now = new Date();
    try {
      await prisma.hostedMember.createMany({ data: ids.map(id => ({ id, billingStatus: "canceled" })) });
      for (const memberId of [primary, alternate]) {
        await prisma.hostedThreadContainer.create({ data: { memberId, ownerMemberId: first,
          participants: { create: [first, second].map(participantMemberId => ({ participantMemberId,
            handleLookupKey: `synthetic_${participantMemberId}`, firstSeenAt: now, lastSeenAt: now })) },
        } });
        await prisma.hostedThreadRoute.create({ data: { channel: "linq", containerMemberId: memberId,
          threadLookupKey: `synthetic_${memberId}`, threadIdentityLookupKey: `synthetic_${memberId}` } });
      }
      await prisma.gameProfile.createMany({ data: [first, second].map(memberId => ({
        memberId, firstNameEncrypted: "synthetic-sealed", timeZone: "UTC",
      })) });
      await prisma.game.create({ data: { id: gameId, createdBy: first, wordsOwnerMemberId: first, status: "live",
        chatContainerMemberId: primary, terms: { v: 1, versions: [] }, termsWordsEncrypted: "synthetic-sealed",
        players: { create: [first, second].map((memberId, seat) => ({ memberId, seat, joinedAt: new Date("2030-01-01T12:00:00Z"), timeZone: "UTC" })) },
      } });
      for (const memberId of [primary, alternate]) {
        expect(await readStrictHostedMemberAccess({ memberId, now, prisma })).toBe(true);
      }
      for (const memberId of [first, second]) {
        expect(await readStrictHostedMemberAccess({ memberId, now, prisma })).toBe(false);
      }
      const claims = await Promise.all([primary, alternate].map(userId => claimHostedRuntime({ prisma, userId, now, processingMode: "default" })));
      const owners = claims.map(claim => {
        if (claim.status === "blocked" || !claim.owner.attemptId) throw new Error("Expected admitted game room.");
        expect(claim.owner.allowanceBeneficiaryMemberId).toBe(primary);
        return { userId: claim.owner.userId, attemptId: claim.owner.attemptId, generation: claim.owner.generation.toString() };
      });
      const records = [primary, alternate].map(memberId => usage(memberId, now));
      const record = (index: number) => recordHostedAiUsageRecordsAndSendLimitNotices({
        accountAllowance: true, noticeDeliveryTarget: null, prisma, runtimeIdentity: owners[index],
        trustedUserId: records[index].memberId, usage: [records[index]],
      });
      await Promise.all([record(0), record(1)]);
      const initial = await prisma.hostedAiUsagePeriod.findMany({ where: { memberId: { in: [primary, alternate] } } });
      expect(initial).toHaveLength(1);
      expect(initial[0].memberId).toBe(primary);
      expect(initial[0].spentUsdMicros).toBe(70n);
      await expect(readHostedAiUsageGate({ memberId: alternate, now, prisma })).resolves.toMatchObject({
        allowed: true, spentUsdMicros: 70n, remainingUsdMicros: 7_499_930n,
      });
      await prisma.hostedAiUsagePeriod.update({ where: { memberId_periodStart: {
        memberId: primary, periodStart: initial[0].periodStart,
      } }, data: { spentUsdMicros: 7_499_965n } });
      records[0] = usage(primary, now);
      records[1] = usage(alternate, now);
      await Promise.all([record(0), record(1)]);
      for (const memberId of [primary, alternate]) {
        await expect(readHostedAiUsageGate({ memberId, now, prisma })).resolves.toMatchObject({
          allowed: false, reason: "ai_usage_limit_exceeded", spentUsdMicros: 7_500_035n, remainingUsdMicros: 0n,
        });
      }
      await prisma.game.update({ where: { id: gameId }, data: { status: "settled", settledAt: new Date(now.getTime() - 8 * 86_400_000), chatContainerMemberId: null } });
      await prisma.hostedThreadContainerParticipant.updateMany({ where: { containerMemberId: alternate }, data: { removedAt: now } });
      await expect(readHostedAiUsageGate({ memberId: alternate, now, prisma })).resolves.toMatchObject({ allowed: false });
      expect(await readStrictHostedMemberAccess({ memberId: alternate, now, prisma })).toBe(false);
      records[1] = usage(alternate, now);
      await record(1);
      await record(1); // Exact callback replay must not spend twice.
      const period = await prisma.hostedAiUsagePeriod.findUniqueOrThrow({ where: { memberId_periodStart: {
        memberId: primary, periodStart: initial[0].periodStart,
      } } });
      expect(period.spentUsdMicros).toBe(7_500_070n);
      await expect(prisma.hostedAiUsage.findUniqueOrThrow({ where: { id: records[1].usageId } })).resolves.toMatchObject({
        memberId: alternate, allowanceBeneficiaryMemberId: primary, allowanceCostUsdMicros: 35n,
      });
      // Ordinary room sponsorship is still independent on the next invocation.
      await prisma.hostedMember.update({ where: { id: first }, data: { billingStatus: "active" } });
      await retireHostedRuntime({ prisma, identity: owners[1], completed: true });
      await releaseHostedRuntimeAfterRetirement({ prisma, identity: owners[1], runnerContainerName: null });
      const paid = await claimHostedRuntime({ prisma, userId: alternate, now, processingMode: "default" });
      if (paid.status === "blocked") throw new Error("Expected ordinarily sponsored room.");
      expect(paid.owner.allowanceBeneficiaryMemberId).toBeNull();
      await expect(readHostedAiUsageGate({ memberId: alternate, now, prisma })).resolves.toMatchObject({ allowed: true, spentUsdMicros: 0n });
    } finally {
      await prisma.game.deleteMany({ where: { id: gameId } });
      await prisma.hostedRuntimeOwner.deleteMany({ where: { userId: { in: ids } } });
      await prisma.hostedThreadContainer.deleteMany({ where: { memberId: { in: ids } } });
      await prisma.hostedMember.deleteMany({ where: { id: { in: ids } } });
      await prisma.$disconnect();
      vi.unstubAllEnvs();
    }
  });

  it("wakes each room borrowing an announcement room once when credit lands there, and no other room", async () => {
    vi.stubEnv("MURPH_GAME_ENABLED", "true");
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    const rooms = await seedExhaustedAnnouncementRoom(prisma, { deliverable: false });
    try {
      await prisma.$transaction(async (tx) => {
        await appendHostedUsageCreditGrantTx({
          effectiveAt: rooms.now, grantUsdMicros: 2_000_000n,
          lockedBeneficiary: await lockHostedUsageCreditBeneficiaryTx({ beneficiaryMemberId: rooms.primary, tx }),
          semanticSourceKey: `synthetic-grant:${rooms.suffix}`,
          source: { kind: "starter", sourceReferenceLookupKey: `synthetic-grant:${rooms.suffix}` },
          tx,
        });
      });
      await rooms.expectHeld(false);
      await signalHostedAllowanceRuntimeRecheck({ client: rooms.client, prisma, userId: rooms.primary });
      rooms.expectEachWokenOnce();
    } finally {
      await rooms.cleanup();
      await prisma.$disconnect();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { celebration: "queued", deliverable: true },
    { celebration: "unroutable", deliverable: false },
  ])("wakes the announcement room and its borrowers once when a referral reward credits it ($celebration celebration)", async ({ deliverable }) => {
    vi.stubEnv("MURPH_GAME_ENABLED", "true");
    setHostedSecureBoxStringTestCodecForTests({ decrypt: input => input.value, encrypt: input => input.value });
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    const rooms = await seedExhaustedAnnouncementRoom(prisma, { deliverable });
    const referralId = `hur_wake_${rooms.suffix}`;
    const minutesAgo = (minutes: number) => new Date(rooms.now.getTime() - minutes * 60_000);
    try {
      await prisma.hostedUsageReferral.create({ data: {
        id: referralId, beneficiaryMemberId: rooms.primary, referrerMemberId: rooms.first,
        referrerSubjectKey: "authenticated-member", targetContainerMemberId: rooms.target, status: "target_bound",
        policyCode: "active_group_v1", policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
        rewardUsdMicros: HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
        humanMessageCount: 15, nonReferrerMessageCount: 8,
        observedEventKeysJson: ["event_1"], observedSpeakerKeysJson: ["speaker_1", "speaker_2"],
        armedAt: minutesAgo(30), targetBoundAt: minutesAgo(20), firstHumanMessageAt: minutesAgo(15),
        lastHumanMessageAt: minutesAgo(5), qualifiedAt: minutesAgo(5), expiresAt: new Date(rooms.now.getTime() + 86_400_000),
      } });
      temporal.client = rooms.client;
      const reconcile = () => reconcileHostedUsageReferralRewardAfterCommit({ prisma, referralId });
      // A room whose route cannot be opened has no celebration destination; its wake runs first anyway.
      const settle = async (firstCall: boolean) => deliverable
        ? await expect(reconcile()).resolves.toEqual(firstCall ? expect.objectContaining({ userId: rooms.primary }) : null)
        : await expect(reconcile()).rejects.toThrow("Hosted thread delivery route is required.");

      await settle(true);
      await rooms.expectHeld(false);
      rooms.expectEachWokenOnce();
      // A retry finds the reward already settled and wakes nobody again.
      await settle(false);
      rooms.expectEachWokenOnce();
      await expect(prisma.hostedUsageReferral.findUniqueOrThrow({ where: { id: referralId } }))
        .resolves.toMatchObject({ status: "rewarded", celebrationQueuedAt: deliverable ? expect.any(Date) : null });
    } finally {
      temporal.client = null;
      setHostedSecureBoxStringTestCodecForTests(null);
      await rooms.cleanup();
      await prisma.$disconnect();
      vi.unstubAllEnvs();
    }
  });
});

/** Two players share an announcement room and two borrowing rooms, plus a
 * three-person room whose own pair game for them borrows the same primary. The
 * same pair also has a room its paying owner funds, and another game has its
 * own rooms. The announcement room starts out of allowance. */
async function seedExhaustedAnnouncementRoom(prisma: PrismaClient, input: { deliverable: boolean }) {
  const suffix = randomUUID();
  const id = (role: string) => `wake_${role}_${suffix}`;
  const [first, second, third, fourth, payer, guest] = ["first", "second", "third", "fourth", "payer", "guest"].map(id);
  const [primary, borrowOne, borrowTwo, crowd, paid, otherPrimary, otherBorrow, target] =
    ["primary", "borrow_one", "borrow_two", "crowd", "paid", "other_primary", "other_borrow", "target"].map(id);
  const people = [first, second, third, fourth, payer, guest];
  const rooms = [primary, borrowOne, borrowTwo, crowd, paid, otherPrimary, otherBorrow, target];
  const gameIds = [id("game"), id("other_game"), id("crowd_game")];
  const now = new Date();
  const signaled: string[] = [];
  const client: HostedRuntimeTemporalSignalClient = {
    withAbortSignal: async (_abortSignal, fn) => await fn(),
    withDeadline: async (_deadline, fn) => await fn(),
    workflow: { signalWithStart: async (_type, options) => { signaled.push(options.workflowId); } },
  };
  const cleanup = async () => {
    await prisma.game.deleteMany({ where: { id: { in: gameIds } } });
    await prisma.hostedMailboxPayload.deleteMany({ where: { userId: primary } });
    await prisma.hostedMailboxItem.deleteMany({ where: { userId: primary } });
    await prisma.hostedMailboxLaneCounter.deleteMany({ where: { userId: primary } });
    await prisma.hostedWorkspace.deleteMany({ where: { userId: primary } });
    await prisma.hostedUsageCreditGrant.deleteMany({ where: { beneficiaryMemberId: primary } });
    await prisma.hostedUsageCreditEntry.deleteMany({ where: { beneficiaryMemberId: primary } });
    await prisma.hostedUsageReferral.deleteMany({ where: { beneficiaryMemberId: primary } });
    await prisma.hostedThreadContainer.deleteMany({ where: { memberId: { in: rooms } } });
    await prisma.hostedMember.deleteMany({ where: { id: { in: [...rooms, ...people] } } });
  };
  try {
    await prisma.hostedMember.createMany({ data: [
      ...people.map(memberId => ({ id: memberId, billingStatus: memberId === payer ? "active" as const : "canceled" as const })),
      ...rooms.map(memberId => ({ id: memberId, billingStatus: "canceled" as const })),
    ] });
    const room = async (memberId: string, ownerMemberId: string, pair: string[]) => {
      await prisma.hostedThreadContainer.create({ data: { memberId, ownerMemberId,
        participants: { create: pair.map(participantMemberId => ({ participantMemberId,
          handleLookupKey: `synthetic_${participantMemberId}`, firstSeenAt: now, lastSeenAt: now })) },
      } });
      if (memberId === primary && input.deliverable) {
        const threadId = `synthetic-thread-${suffix}`;
        const accountLookupKey = `synthetic-account-${suffix}`;
        const threadIdentityLookupKey = createHostedExternalThreadIdentityLookupKey({ channel: "linq", threadId });
        const threadLookupKey = createHostedExternalThreadLookupKey({ accountLookupKey, channel: "linq", threadId });
        if (!threadIdentityLookupKey || !threadLookupKey) throw new Error("Expected blinded thread lookup keys.");
        await prisma.hostedThreadRoute.create({ data: { channel: "linq", containerMemberId: memberId,
          deliveryRouteEncrypted: await sealHostedThreadDeliveryRoute({ containerMemberId: memberId, prisma,
            route: buildHostedThreadDeliveryRoute({ accountLookupKey, channel: "linq", threadId }) }),
          threadIdentityLookupKey, threadLookupKey } });
        return;
      }
      await prisma.hostedThreadRoute.create({ data: { channel: "linq", containerMemberId: memberId,
        threadLookupKey: `synthetic_${memberId}`, threadIdentityLookupKey: `synthetic_${memberId}` } });
    };
    for (const memberId of [primary, borrowOne, borrowTwo]) await room(memberId, first, [first, second]);
    await room(crowd, first, [first, second, guest]);
    // Same pair, but its paying owner gives it its own balance.
    await room(paid, payer, [first, second]);
    for (const memberId of [otherPrimary, otherBorrow]) await room(memberId, third, [third, fourth]);
    // A room with no players, used as a referral target.
    await room(target, first, []);
    await prisma.gameProfile.createMany({ data: [first, second, third, fourth].map(memberId => ({
      memberId, firstNameEncrypted: "synthetic-sealed", timeZone: "UTC",
    })) });
    // The crowd room's game is created last, so the pair's primary stays the first game's room.
    for (const [gameId, chatContainerMemberId, pair] of [
      [gameIds[0], primary, [first, second]], [gameIds[1], otherPrimary, [third, fourth]], [gameIds[2], crowd, [first, second]],
    ] as const) {
      await prisma.game.create({ data: { id: gameId, createdBy: pair[0], wordsOwnerMemberId: pair[0], status: "live",
        chatContainerMemberId, terms: { v: 1, versions: [] }, termsWordsEncrypted: "synthetic-sealed",
        players: { create: pair.map((memberId, seat) => ({ memberId, seat, joinedAt: new Date("2030-01-01T12:00:00Z"), timeZone: "UTC" })) },
      } });
    }
    // The paid room is funded by the game too; only its own access stops it borrowing.
    const funding = Object.fromEntries(await readGameChatFundingRooms({ memberIds: rooms, now, prisma }));
    expect(funding).toEqual({
      [primary]: primary, [borrowOne]: primary, [borrowTwo]: primary, [crowd]: primary, [paid]: primary,
      [otherPrimary]: otherPrimary, [otherBorrow]: otherPrimary,
    });
    // The inverse read must agree with that forward map: a funder's borrowers are
    // the rooms it funds, minus itself and the room with its own access.
    for (const funder of [primary, otherPrimary, first]) {
      const expected = Object.entries(funding).flatMap(([room, funds]) =>
        funds === funder && room !== funder && room !== paid ? [room] : []);
      expect((await readGameChatAllowanceBorrowers({ beneficiaryMemberId: funder, now, prisma })).sort()).toEqual(expected.sort());
    }

    await resolveHostedAiUsageGate({ memberId: primary, now, prisma });
    const period = await prisma.hostedAiUsagePeriod.findFirstOrThrow({ where: { memberId: primary } });
    await prisma.hostedAiUsagePeriod.update({
      where: { memberId_periodStart: { memberId: primary, periodStart: period.periodStart } },
      data: { blockedAt: now, spentUsdMicros: period.limitUsdMicros },
    });
  } catch (error) {
    await cleanup();
    throw error;
  }
  const expectHeld = async (held: boolean) => {
    for (const memberId of [primary, borrowOne, borrowTwo, crowd]) {
      await expect(readHostedAiUsageGate({ memberId, now, prisma })).resolves.toMatchObject(
        held ? { allowed: false, reason: "ai_usage_limit_exceeded" } : { allowed: true },
      );
    }
  };
  await expectHeld(true);
  return {
    cleanup, client, first, now, primary, suffix, target, expectHeld,
    /** The announcement room and each borrower once; never the paid or unrelated rooms. */
    expectEachWokenOnce() {
      expect([...signaled].sort()).toEqual([primary, borrowOne, borrowTwo, crowd].sort().map(memberId => `hosted-user-runtime:${memberId}`));
    },
  };
}

function usage(memberId: string, now: Date): AssistantUsageRecord {
  const turnId = `funding_turn_${randomUUID()}`;
  return {
    schema: "murph.assistant-usage.v1", usageId: `${turnId}.attempt-1`, memberId,
    turnId, sessionId: turnId, attemptCount: 1, occurredAt: now.toISOString(), provider: "openai",
    providerName: "OpenAI", requestedModel: "gpt-6-luna", servedModel: "gpt-6-luna",
    providerRequestId: null, providerRequestOrdinal: 0, providerRequestOutcome: "succeeded",
    routeId: null, rawUsageJson: null, rawUsageJsonHash: null, turnProfileJson: null,
    usageExtractionVersion: "openai-responses-v1", usageExtractionSourcePath: "openai.responses.usage",
    apiKeyEnv: "OPENAI_API_KEY", baseUrl: "https://api.openai.com/v1", credentialSource: "platform",
    featureKey: null, surface: "linq", triggerKind: "conversation", reportingUserId: null,
    gatewayTags: [], tokenPricingBasis: "standard",
    inputTokens: 120, cachedInputTokens: 12, outputTokens: 45, reasoningTokens: 0,
    cacheWriteTokens: null, totalTokens: 165,
  };
}
