import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import type { AssistantUsageRecord } from "@murphai/hosted-execution/assistant-usage";
import { describe, expect, it, vi } from "vitest";
import { readGameChatFundingRooms } from "@/src/lib/game/chat-access";
import { claimHostedRuntime, retireHostedRuntime, releaseHostedRuntimeAfterRetirement } from "@/src/lib/hosted-execution/runtime-owner";
import { readStrictHostedMemberAccess } from "@/src/lib/hosted-onboarding/member-access";
import { readHostedAiUsageGate, resolveHostedAiUsageGate } from "@/src/lib/hosted-execution/usage-allowance";
import { recordHostedAiUsageRecordsAndSendLimitNotices } from "@/src/lib/hosted-execution/usage";
import { appendHostedUsageCreditGrantTx } from "@/src/lib/hosted-execution/usage-credit-grant";
import { lockHostedUsageCreditBeneficiaryTx } from "@/src/lib/hosted-execution/usage-credit-ledger";
import { signalHostedAllowanceRuntimeRecheck } from "@/src/lib/hosted-orchestration/signal-runtime";
import type { HostedRuntimeTemporalSignalClient } from "@/src/lib/hosted-orchestration/temporal-client";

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
    const suffix = randomUUID();
    const id = (role: string) => `wake_${role}_${suffix}`;
    const [first, second, third, fourth, payer] = ["first", "second", "third", "fourth", "payer"].map(id);
    const [primary, borrowOne, borrowTwo, paid, otherPrimary, otherBorrow] =
      ["primary", "borrow_one", "borrow_two", "paid", "other_primary", "other_borrow"].map(id);
    const people = [first, second, third, fourth, payer];
    const rooms = [primary, borrowOne, borrowTwo, paid, otherPrimary, otherBorrow];
    const gameIds = [id("game"), id("other_game")];
    const now = new Date();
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
        await prisma.hostedThreadRoute.create({ data: { channel: "linq", containerMemberId: memberId,
          threadLookupKey: `synthetic_${memberId}`, threadIdentityLookupKey: `synthetic_${memberId}` } });
      };
      for (const memberId of [primary, borrowOne, borrowTwo]) await room(memberId, first, [first, second]);
      // Same pair, but its paying owner gives it its own balance.
      await room(paid, payer, [first, second]);
      for (const memberId of [otherPrimary, otherBorrow]) await room(memberId, third, [third, fourth]);
      await prisma.gameProfile.createMany({ data: [first, second, third, fourth].map(memberId => ({
        memberId, firstNameEncrypted: "synthetic-sealed", timeZone: "UTC",
      })) });
      for (const [gameId, chatContainerMemberId, pair] of [
        [gameIds[0], primary, [first, second]], [gameIds[1], otherPrimary, [third, fourth]],
      ] as const) {
        await prisma.game.create({ data: { id: gameId, createdBy: pair[0], wordsOwnerMemberId: pair[0], status: "live",
          chatContainerMemberId, terms: { v: 1, versions: [] }, termsWordsEncrypted: "synthetic-sealed",
          players: { create: pair.map((memberId, seat) => ({ memberId, seat, joinedAt: new Date("2030-01-01T12:00:00Z"), timeZone: "UTC" })) },
        } });
      }
      // The paid room is funded by the game too; only its own access stops it borrowing.
      expect(Object.fromEntries(await readGameChatFundingRooms({ memberIds: rooms, now, prisma }))).toEqual({
        [primary]: primary, [borrowOne]: primary, [borrowTwo]: primary, [paid]: primary,
        [otherPrimary]: otherPrimary, [otherBorrow]: otherPrimary,
      });

      await resolveHostedAiUsageGate({ memberId: primary, now, prisma });
      const period = await prisma.hostedAiUsagePeriod.findFirstOrThrow({ where: { memberId: primary } });
      await prisma.hostedAiUsagePeriod.update({
        where: { memberId_periodStart: { memberId: primary, periodStart: period.periodStart } },
        data: { blockedAt: now, spentUsdMicros: period.limitUsdMicros },
      });
      for (const memberId of [primary, borrowOne, borrowTwo]) {
        await expect(readHostedAiUsageGate({ memberId, now, prisma })).resolves.toMatchObject({
          allowed: false, reason: "ai_usage_limit_exceeded",
        });
      }

      await prisma.$transaction(async (tx) => {
        await appendHostedUsageCreditGrantTx({
          effectiveAt: now, grantUsdMicros: 2_000_000n,
          lockedBeneficiary: await lockHostedUsageCreditBeneficiaryTx({ beneficiaryMemberId: primary, tx }),
          semanticSourceKey: `synthetic-grant:${suffix}`,
          source: { kind: "starter", sourceReferenceLookupKey: `synthetic-grant:${suffix}` },
          tx,
        });
      });
      for (const memberId of [primary, borrowOne, borrowTwo]) {
        await expect(readHostedAiUsageGate({ memberId, now, prisma })).resolves.toMatchObject({ allowed: true });
      }

      const signaled: string[] = [];
      const client: HostedRuntimeTemporalSignalClient = {
        withAbortSignal: async (_abortSignal, fn) => await fn(),
        withDeadline: async (_deadline, fn) => await fn(),
        workflow: { signalWithStart: async (_type, options) => { signaled.push(options.workflowId); } },
      };
      await signalHostedAllowanceRuntimeRecheck({ client, prisma, userId: primary });
      expect(signaled.at(-1)).toBe(`hosted-user-runtime:${primary}`);
      expect(signaled.slice(0, -1).sort()).toEqual([borrowOne, borrowTwo].sort().map(memberId => `hosted-user-runtime:${memberId}`));
    } finally {
      await prisma.game.deleteMany({ where: { id: { in: gameIds } } });
      await prisma.hostedUsageCreditGrant.deleteMany({ where: { beneficiaryMemberId: primary } });
      await prisma.hostedUsageCreditEntry.deleteMany({ where: { beneficiaryMemberId: primary } });
      await prisma.hostedThreadContainer.deleteMany({ where: { memberId: { in: rooms } } });
      await prisma.hostedMember.deleteMany({ where: { id: { in: [...rooms, ...people] } } });
      await prisma.$disconnect();
      vi.unstubAllEnvs();
    }
  });
});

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
