import { parseInput, RequestInputError } from "@murphai/hosted-execution/request-input";
import { parseHostedRuntimeSnapshotCommand, parseHostedRuntimeReplicaPutCommand } from "@murphai/hosted-execution/runtime-resources";
import { createJsonErrorResponse } from "@/src/lib/http";
import { runWithPrismaOperationTimings, type PrismaOperationTiming } from "@/src/lib/prisma-operation-timing";
import { reconcileHostedRuntimeUploads } from "@/src/lib/hosted-execution/runtime-upload-recovery";
const uploadRecovery = vi.hoisted(() => ({ purge: vi.fn(), ensure: vi.fn() }));
vi.mock("@/src/lib/hosted-execution/control", () => ({
  readHostedExecutionControlClientIfConfigured: () => ({ purgeRuntimeResource: uploadRecovery.purge, ensureRuntimeProcessing: uploadRecovery.ensure }),
}));
import { randomUUID } from "node:crypto";
import { createCloudflareHostedControlClient } from "@murphai/cloudflare-hosted-control/client";
import { startHostedDirectRuntimeWakeBestEffort } from "@/src/lib/hosted-execution/direct-runtime-wake";
import { readFile } from "node:fs/promises";
import { Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  recordHostedRuntimeFailure,
  isHostedRuntimeDeletionReady,
  authorizeHostedRuntimeProvider,
  recordHostedRuntimeTargetRetired,
  claimHostedRuntime,
  readHostedRuntimeDirectWakeOwner,
  prepareHostedRuntimeLaunch,
  recordHostedRuntimeAccepted,
  releaseHostedRuntimeAfterRetirement,
  releaseHostedRuntimeAfterCompletion,
  requireHostedRuntimeOwnerTx,
  requireHostedRuntimeCallback,
  retireHostedRuntime,
  revokeHostedRuntimeAiUsageTx,
  type HostedRuntimeIdentity,
  type HostedRuntimeOwner,
} from "@/src/lib/hosted-execution/runtime-owner";
import { markDormantRuntimeAfterStop, recordRuntimeMemberInteraction } from "@/src/lib/hosted-execution/runtime-dormancy";
import { executeHostedRuntimeOwnerCommand } from "@/src/lib/hosted-execution/runtime-owner-control";
import type { HostedRuntimeOwnerCommand } from "@murphai/hosted-execution/runtime-owner";
import { readHostedAiUsageGate } from "@/src/lib/hosted-execution/usage-allowance";
import { recordHostedAiUsageRecordsAndSendLimitNotices } from "@/src/lib/hosted-execution/usage";
import { buildHostedLiveUsageRecord } from "@murphai/hosted-execution/assistant-usage";
import { executeHostedRuntimeReplicaPutCommand } from "@/src/lib/hosted-execution/runtime-replica-puts";
import { hostedWorkspaceSnapshotObjectKey, hostedBrowserVaultReplicaUserPrefix, listHostedBrowserVaultReplicaSiblingObjectKeys } from "@murphai/hosted-execution/storage-paths";
import { lockHostedMemberRow } from "@/src/lib/hosted-onboarding/shared";
import { HOSTED_HEALTH_DATA_CONSENT_SCOPE, revokeHostedConsentScope } from "@/src/lib/legal/consent";
import { createPrismaClient } from "@/src/lib/prisma";
import { checkpointHostedRuntimeWorkspace } from "@/src/lib/hosted-workspace/runtime-publication";
import { claimHostedRuntimeResourceCleanup, acknowledgeHostedRuntimeOrphanPurge, runHostedRuntimeResourceCleanup } from "@/src/lib/hosted-execution/runtime-resource-cleanup";
import { recordRuntimeOrphansTx, snapshotOrphanCandidates } from "@/src/lib/hosted-execution/runtime-orphans";
import { HOSTED_RUNTIME_SNAPSHOT_RECOVERY_RETENTION_MS } from "@murphai/hosted-execution/runtime-resources";
import { executeHostedRuntimeMediaCommand, lockHostedRuntimeMediaTx } from "@/src/lib/hosted-execution/runtime-media";
import { executeHostedRuntimeSnapshotCommand } from "@/src/lib/hosted-execution/runtime-snapshots";
import { parseHostedWorkspaceSnapshotUploadSession } from "@murphai/hosted-execution/workspace-snapshot-store";
import { HOSTED_WORKSPACE_SNAPSHOT_ENCRYPTION_SCHEME, HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA, HOSTED_WORKSPACE_SNAPSHOT_V2_AAD_PURPOSE } from "@murphai/hosted-execution/workspace-snapshot-v2";

const databaseUrl = process.env.DATABASE_URL ?? "";
const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled) {
  const url = new URL(databaseUrl);
  if (!["postgres:", "postgresql:"].includes(url.protocol)
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.searchParams.has("host")) {
    throw new Error("Runtime ownership proof requires a loopback PostgreSQL database.");
  }
}

describe.skipIf(!enabled)("Postgres runtime ownership", () => {
  let first: PrismaClient;
  let second: PrismaClient;
  let observer: PrismaClient;
  let blockerClient: PrismaClient;
  const members: string[] = [];

  beforeAll(async () => {
    first = createPrismaClient({ databaseUrl, poolMax: 1 });
    second = createPrismaClient({ databaseUrl, poolMax: 1 });
    observer = createPrismaClient({ databaseUrl, poolMax: 1 });
    blockerClient = createPrismaClient({ databaseUrl, poolMax: 1 });
  });

  afterAll(async () => {
    if (observer) {
      await observer.hostedRuntimeMedia.deleteMany({ where: { userId: { in: members } } });
      await observer.hostedRuntimeSnapshotUpload.deleteMany({ where: { userId: { in: members } } });
      await observer.hostedRuntimePutDrain.deleteMany({ where: { userId: { in: members } } });
      await observer.hostedRuntimeOrphan.deleteMany({ where: { userId: { in: members } } });
      await observer.hostedRuntimeOwner.deleteMany({ where: { userId: { in: members } } });
      await observer.hostedThreadContainer.deleteMany({ where: { memberId: { in: members } } });
      await observer.game.deleteMany({ where: { wordsOwnerMemberId: { in: members } } });
      await observer.hostedMember.deleteMany({ where: { id: { in: members } } });
    }
    await Promise.all([first?.$disconnect(), second?.$disconnect(), observer?.$disconnect(), blockerClient?.$disconnect()]);
  });

  async function member(billingStatus: "active" | "paused" | "not_started" = "active") {
    const id = `runtime_proof_${randomUUID()}`;
    members.push(id);
    await observer.hostedMember.create({ data: { id, billingStatus } });
    return id;
  }

  async function claim(userId: string, prisma = first) {
    const result = await claimHostedRuntime({ prisma, userId, processingMode: "default" });
    if (result.status === "blocked") throw new Error(`Unexpected admission rejection: ${result.reason}`);
    return result;
  }

  it.each([false, true])("charges a first claim with no prior debt (idle row: %s)", async idleRow => {
    const userId = await member();
    if (idleRow) await observer.hostedRuntimeOwner.create({ data: { userId } });
    const now = new Date("2030-01-01T12:00:00Z");
    const result = await claimHostedRuntime({ prisma: first, userId, processingMode: "default", now });
    expect(result).toMatchObject({ status: "claimed", owner: {
      startDebtUntil: new Date("2030-01-01T12:03:00Z"), generation: 1n,
    } });
  });

  it("admits twelve fresh attempts, blocks without writes, and refills exactly at retryAt", async () => {
    const userId = await member();
    const now = new Date("2030-01-01T12:00:00Z");
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      const result = await claimHostedRuntime({ prisma: first, userId, processingMode: "default", now });
      expect(result.status).toBe("claimed");
      if (result.status === "blocked") throw new Error("Unexpected budget rejection");
      expect(result.owner.generation).toBe(BigInt(attempt));
      const runtime = identity(result.owner);
      expect(await retireHostedRuntime({ prisma: first, identity: runtime })).toBe(true);
      expect(await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: runtime, runnerContainerName: null })).toBe(true);
    }
    const before = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(before.startDebtUntil).toEqual(new Date("2030-01-01T12:36:00Z"));
    for (const processingMode of ["default", "system_mailbox", "inbox_media_retention"] as const) {
      expect(await claimHostedRuntime({ prisma: second, userId, processingMode, now })).toEqual({
        cutover: "postgres", status: "blocked", reason: "start_budget", retryAt: "2030-01-01T12:03:00.000Z",
      });
    }
    expect(await claimHostedRuntime({ prisma: first, userId, processingMode: "default",
      now: new Date("2030-01-01T12:02:59.999Z") })).toMatchObject({ status: "blocked" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(before);
    expect(await claimHostedRuntime({ prisma: first, userId, processingMode: "default",
      now: new Date("2030-01-01T12:03:00Z") })).toMatchObject({ status: "claimed", owner: {
      generation: 13n, startDebtUntil: new Date("2030-01-01T12:39:00Z"),
    } });
  });

  it("lets concurrent callers share one newly charged attempt at the budget boundary", async () => {
    const userId = await member();
    const now = new Date("2030-01-01T12:00:00Z");
    await observer.hostedRuntimeOwner.create({ data: { userId, startDebtUntil: new Date("2030-01-01T12:33:00Z") } });
    const results = await Promise.all([first, second].map(prisma =>
      claimHostedRuntime({ prisma, userId, processingMode: "default", now })));
    expect(results.map(result => result.status).sort()).toEqual(["claimed", "existing"]);
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toMatchObject({
      generation: 1n, startDebtUntil: new Date("2030-01-01T12:36:00Z"),
    });
  });

  it.each([
    ["starting", "default"], ["active", "default"], ["retiring", "default"], ["starting", "system_mailbox"],
  ] as const)("does not charge an existing %s / %s owner with exhausted debt", async (phase, processingMode) => {
    // An active owner needs its launched target; the other phases are set directly.
    const userId = phase === "active" ? (await launchedRuntime()).userId : await member();
    if (phase !== "active") await claim(userId);
    const startDebtUntil = new Date("2030-01-01T12:36:00Z");
    await observer.hostedRuntimeOwner.update({ where: { userId },
      data: phase === "active" ? { startDebtUntil } : { phase, processingMode, startDebtUntil } });
    expect(await claimHostedRuntime({ prisma: first, userId, processingMode: "default",
      now: new Date("2030-01-01T12:00:00Z") })).toMatchObject({ status: "existing", owner: { startDebtUntil } });
    expect((await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).startDebtUntil).toEqual(startDebtUntil);
  });

  it.each(["cold", "warm", "target_retired"])("preserves exhausted debt through %s release and account deletion", async path => {
    const { userId, runtime, target, send } = await launchedRuntime();
    const startDebtUntil = new Date(Date.now() + 36 * 60_000);
    await observer.hostedRuntimeOwner.update({ where: { userId }, data: { startDebtUntil } });
    if (path === "target_retired") {
      expect(await send({ operation: "target_retired", runnerContainerName: target })).toMatchObject({ status: "updated" });
    } else {
      expect(await send({ operation: "retire", ...runtime, completed: path === "warm" })).toMatchObject({ status: "updated" });
      expect((await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).startDebtUntil).toEqual(startDebtUntil);
      expect(await send({ operation: path === "warm" ? "release_completed" : "release", ...runtime,
        runnerContainerName: target })).toMatchObject({ status: "updated" });
    }
    const before = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(before).toMatchObject({ phase: "idle", startDebtUntil });
    expect(await send({ operation: "claim", processingMode: "default" })).toEqual({
      cutover: "postgres", status: "blocked", owner: null, blockedReason: "start_budget",
      retryAt: new Date(startDebtUntil.getTime() - 33 * 60_000).toISOString(),
    });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(before);
    if (path === "warm") {
      expect(await send({ operation: "target_retired", runnerContainerName: target })).toMatchObject({ status: "updated" });
    }
    await observer.hostedMember.delete({ where: { id: userId } });
    expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(true);
    expect((await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).startDebtUntil).toEqual(startDebtUntil);
  });

  async function launchedRuntime() {
    const userId = await member();
    const owner = (await claim(userId)).owner;
    const runtime = identity(owner);
    const target = "synthetic-retirement-slot";
    const send = (command: HostedRuntimeOwnerCommand, prisma = first) =>
      executeHostedRuntimeOwnerCommand({ prisma, userId, command });
    expect(await send({ operation: "prepare_launch", ...runtime, runnerContainerName: target,
      workspaceVersion: "0", providerEgressTokenHash: null, platformAiUsageAllowed: true, processingMode: "default",
    })).toMatchObject({ status: "updated" });
    expect(await send({ operation: "accepted", ...runtime })).toMatchObject({ status: "updated" });
    return { userId, owner, runtime, target, send };
  }

  it.each(["release", "target_retired"] as const)("parks every mode only after a confirmed stop through %s", async path => {
    const { userId, runtime, send, target } = await launchedRuntime();
    const old = new Date(Date.now() - 61 * 86_400_000);
    await observer.hostedMember.update({ where: { id: userId }, data: { createdAt: old, companionLastContactAt: new Date() } });
    expect(await send({ operation: "target_retired", runnerContainerName: "obsolete-slot" })).toMatchObject({ status: "stale" });
    expect(await send({ operation: "claim", processingMode: "default" })).toMatchObject({ status: "existing" });
    if (path === "release") {
      await send({ operation: "retire", ...runtime, completed: false });
      await send({ operation: "release", ...runtime, runnerContainerName: target });
    } else {
      await send({ operation: "complete", ...runtime, settledRunnerContainerName: target, immediateRecheckRequested: false });
      expect((await first.hostedMember.findUniqueOrThrow({ where: { id: userId } })).runtimeDormantAt).toBeNull();
      await send({ operation: "target_retired", runnerContainerName: target });
    }
    await recordRuntimeMemberInteraction(first, userId, old);
    for (const processingMode of ["default", "system_mailbox", "inbox_media_retention"] as const) {
      expect(await send({ operation: "claim", processingMode })).toMatchObject({ status: "blocked", blockedReason: "admission" });
    }
    await recordRuntimeMemberInteraction(first, userId);
    await send({ operation: "target_retired", runnerContainerName: target });
    expect(await send({ operation: "claim", processingMode: "default" })).toMatchObject({ status: "claimed" });
  });

  it("honors the most recent interaction to the millisecond at the 60-day boundary", async () => {
    const id = await member();
    const now = new Date();
    const cutoff = new Date(now.getTime() - 60 * 86_400_000);
    await observer.hostedMember.update({ where: { id }, data: { createdAt: cutoff, runtimeLastInteractionAt: cutoff } });
    await first.$transaction(tx => markDormantRuntimeAfterStop(tx, id, new Date(now.getTime() - 1)));
    expect((await first.hostedMember.findUniqueOrThrow({ where: { id } })).runtimeDormantAt).toBeNull();
    await first.$transaction(tx => markDormantRuntimeAfterStop(tx, id, now));
    expect((await first.hostedMember.findUniqueOrThrow({ where: { id } })).runtimeDormantAt).toBeInstanceOf(Date);
  });

  it("a returning member wins a concurrent shutdown", async () => {
    const { userId, target } = await launchedRuntime();
    await first.hostedMember.update({ where: { id: userId }, data: { createdAt: new Date(Date.now() - 70 * 86_400_000) } });
    await Promise.all([
      recordHostedRuntimeTargetRetired({ prisma: first, userId, runnerContainerName: target }),
      recordRuntimeMemberInteraction(second, userId),
    ]);
    expect(await claimHostedRuntime({ prisma: observer, userId, processingMode: "default" })).toMatchObject({ status: "claimed" });
  });

  it("uses retained inbound history for older members and ignores outbound-only days", async () => {
    const { userId, target } = await launchedRuntime();
    await first.hostedMember.update({ where: { id: userId }, data: { createdAt: new Date(Date.now() - 70 * 86_400_000) } });
    const now = new Date();
    const dayUtc = new Date(now.toISOString().slice(0, 10));
    await first.hostedLinqDailyState.create({ data: { memberId: userId, dayUtc, firstSeenAt: now, lastSeenAt: now, inboundCount: 1 } });
    await recordHostedRuntimeTargetRetired({ prisma: first, userId, runnerContainerName: target });
    expect((await observer.hostedMember.findUniqueOrThrow({ where: { id: userId } })).runtimeDormantAt).toBeNull();
    await first.hostedLinqDailyState.update({ where: { memberId_dayUtc: { memberId: userId, dayUtc } }, data: { inboundCount: 0, outboundCount: 1 } });
    await observer.$transaction(tx => markDormantRuntimeAfterStop(tx, userId, now));
    expect((await observer.hostedMember.findUniqueOrThrow({ where: { id: userId } })).runtimeDormantAt).toBeInstanceOf(Date);
  });

  async function gameFundingRooms(now: Date) {
    const primary = await member();
    const duplicate = await member();
    const firstPlayer = await member();
    const secondPlayer = await member();
    const ids = [primary, duplicate, firstPlayer, secondPlayer];
    await observer.hostedMember.updateMany({ where: { id: { in: ids } }, data: { billingStatus: "not_started" } });
    for (const room of [primary, duplicate]) {
      await observer.hostedThreadContainer.create({ data: { memberId: room, ownerMemberId: firstPlayer } });
      await observer.hostedThreadRoute.create({ data: {
        channel: "linq", containerMemberId: room, threadLookupKey: `synthetic-thread-${room}`,
        threadIdentityLookupKey: `synthetic-identity-${room}`,
      } });
      await observer.hostedThreadContainerParticipant.createMany({ data: [firstPlayer, secondPlayer].map(participantMemberId => ({
        containerMemberId: room, participantMemberId, handleLookupKey: `synthetic_${participantMemberId}`,
        firstSeenAt: now, lastSeenAt: now,
      })) });
    }
    await observer.gameProfile.createMany({ data: [firstPlayer, secondPlayer].map(memberId => ({
      memberId, firstNameEncrypted: "synthetic-sealed-name", timeZone: "UTC",
    })) });
    const game = await observer.game.create({ data: {
      id: `runtime_funding_${randomUUID()}`, createdBy: firstPlayer, wordsOwnerMemberId: firstPlayer, status: "live",
      chatContainerMemberId: primary,
      terms: { v: 1, versions: [] }, termsWordsEncrypted: "synthetic-sealed-terms",
      players: { create: [firstPlayer, secondPlayer].map((memberId, seat) => ({
        memberId, seat, joinedAt: new Date("2030-01-01T12:00:00Z"), timeZone: "UTC", dayOne: now,
      })) },
    } });
    return { primary, duplicate, firstPlayer, secondPlayer, game };
  }

  it.each([false, true])("leaves admission available after failed direct transport (retained target: %s)", async retainedTarget => {
    const userId = await member();
    if (retainedTarget) {
      await observer.hostedRuntimeOwner.create({ data: {
        userId, phase: "idle", generation: 1n,
        allocationId: "standby-claim-11111111-1111-4111-8111-111111111111",
        runnerContainerName: "synthetic-retained-runner",
      } });
    }
    const before = await observer.hostedRuntimeOwner.findUnique({ where: { userId } });
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("fetch failed"));
    const client = createCloudflareHostedControlClient({
      baseUrl: "https://runtime.example.test", getBearerToken: async () => "synthetic-token", fetchImpl,
    });
    uploadRecovery.ensure.mockImplementation(client.ensureRuntimeProcessing);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await startHostedDirectRuntimeWakeBestEffort({ userId, source: "linq" });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(await observer.hostedRuntimeOwner.findUnique({ where: { userId } })).toEqual(before);
      // The same canonical claim used by the Worker's Temporal callback must
      // acquire immediately, rather than return an abandoned starting owner.
      expect(await executeHostedRuntimeOwnerCommand({
        prisma: second, userId, command: { operation: "claim", processingMode: "default" },
      })).toMatchObject({ cutover: "postgres", status: "claimed", owner: { phase: "starting" } });
    } finally {
      warning.mockRestore();
      uploadRecovery.ensure.mockReset();
    }
  });

  it("reads eligible live admission on a read-only connection without changing the owner", async () => {
    const userId = await member();
    const claimed = (await claim(userId)).owner;
    await prepareHostedRuntimeLaunch({ prisma: first, identity: identity(claimed),
      runnerContainerName: "synthetic-live-runner", workspaceVersion: "0", providerEgressTokenHash: null,
      platformAiUsageAllowed: true,
    });
    const expected = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    await first.$executeRawUnsafe("SET default_transaction_read_only = on");
    try {
      const operations: PrismaOperationTiming[] = [];
      expect(await runWithPrismaOperationTimings(operations,
        () => readHostedRuntimeDirectWakeOwner({ prisma: first, userId }))).toEqual(expected);
      expect(operations).toHaveLength(2);
    } finally {
      await first.$executeRawUnsafe("SET default_transaction_read_only = off");
    }
    expect(await observer.hostedRuntimeOwner.findUnique({ where: { userId } })).toEqual(expected);
  });

  it.each(["not_started", "suspended", "consent_revoked"] as const)("does not supply live admission for a %s member", async restriction => {
    const userId = await member();
    const claimed = (await claim(userId)).owner;
    await prepareHostedRuntimeLaunch({ prisma: first, identity: identity(claimed),
      runnerContainerName: "synthetic-live-runner", workspaceVersion: "0", providerEgressTokenHash: null,
      platformAiUsageAllowed: true,
    });
    if (restriction === "consent_revoked") {
      await observer.hostedConsentGrant.create({ data: {
        memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE, status: "granted",
        documentVersionsJson: {}, source: "runtime_owner_proof", grantedAt: new Date(),
      } });
      await revokeHostedConsentScope({ prisma: observer, memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE });
    } else {
      await observer.hostedMember.update({ where: { id: userId }, data: restriction === "not_started"
        ? { billingStatus: "not_started" } : { suspendedAt: new Date() } });
    }
    expect(await readHostedRuntimeDirectWakeOwner({ prisma: first, userId })).toBeNull();
    expect(await claimHostedRuntime({ prisma: second, userId, processingMode: "default" }))
      .toMatchObject({ status: "blocked", reason: "admission" });
  });

  it("locks the member before the owner and sees retirement while blocked", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const readerPid = await backendPid(first);
    const holderPid = await backendPid(blockerClient);
    const locked = deferred();
    const release = deferred();
    const holding = blockerClient.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM hosted_member WHERE id = ${userId} FOR UPDATE`;
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const reading = first.$transaction((tx) => requireHostedRuntimeOwnerTx(tx, runtime));
    const settled = Promise.allSettled([reading]);
    try {
      await waitBlocked(observer, readerPid, holderPid);
      // An owner-only retirement must be able to finish before the member is released.
      await second.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`;
        await tx.hostedRuntimeOwner.update({ where: { userId }, data: { phase: "retiring" } });
      });
    } finally {
      release.resolve();
      await Promise.all([holding, settled]);
    }
    await expect(reading).rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
  });

  it("locks the member and fetches current callback authority in one statement", async () => {
    const userId = await member();
    const claimed = (await claim(userId)).owner;
    const expected = await observer.hostedRuntimeOwner.update({ where: { userId }, data: {
      generation: 9007199254740993n,
      runnerContainerName: "synthetic-locked-owner",
      workspaceVersion: 9007199254740995n,
      providerEgressTokenHash: "synthetic-provider-hash",

      platformAiUsageAllowed: true,
      allowanceBeneficiaryMemberId: "synthetic-frozen-beneficiary",
      failureCount: 2,
      lastErrorCode: "SYNTHETIC_FAILURE",
    } });
    expect(expected.attemptId).toBe(claimed.attemptId);
    await first.$transaction(async (tx) => {
      const raw = vi.spyOn(tx, "$queryRaw");
      const ownerRead = vi.spyOn(tx.hostedRuntimeOwner, "findUnique");
      const memberRead = vi.spyOn(tx.hostedMember, "findUnique");
      try {
        expect(await requireHostedRuntimeOwnerTx(tx, identity(expected))).toEqual(expected);
        expect(raw.mock.calls.length + ownerRead.mock.calls.length + memberRead.mock.calls.length).toBe(1);
      } finally {
        raw.mockRestore();
        ownerRead.mockRestore();
        memberRead.mockRestore();
      }
    });
  });

  it("freezes shared game funding for one invocation and recomputes only after release", async () => {
    vi.stubEnv("MURPH_GAME_ENABLED", "true");
    const now = new Date("2030-01-15T12:00:00Z");
    try {
      const { primary, duplicate, firstPlayer, game } = await gameFundingRooms(now);
      const firstClaim = await claimHostedRuntime({ prisma: first, userId: duplicate!, processingMode: "default", now });
      expect(firstClaim.status).toBe("claimed");
      if (firstClaim.status === "blocked") throw new Error("Synthetic game room admission failed.");
      expect(firstClaim.owner.allowanceBeneficiaryMemberId).toBe(primary);
      const initialIdentity = identity(firstClaim.owner);
      const launch = { prisma: first, identity: initialIdentity, runnerContainerName: "synthetic-funded-runner",
        workspaceVersion: "1", providerEgressTokenHash: null, platformAiUsageAllowed: true };
      await prepareHostedRuntimeLaunch(launch);
      const reads: PrismaOperationTiming[] = [];
      expect(await runWithPrismaOperationTimings(reads,
        () => readHostedRuntimeDirectWakeOwner({ prisma: first, userId: duplicate! })))
        .toMatchObject({ attemptId: initialIdentity.attemptId, allowanceBeneficiaryMemberId: primary });
      expect(reads).toHaveLength(5);

      // Changing the canonical room cannot move already admitted usage.
      await observer.game.update({ where: { id: game.id }, data: { chatContainerMemberId: duplicate! } });
      const retry = await claimHostedRuntime({ prisma: second, userId: duplicate!, processingMode: "default", now });
      expect(retry).toMatchObject({ status: "existing", owner: {
        attemptId: initialIdentity.attemptId, allowanceBeneficiaryMemberId: primary,
      } });
      expect((await prepareHostedRuntimeLaunch(launch)).allowanceBeneficiaryMemberId).toBe(primary);
      const wire = await executeHostedRuntimeOwnerCommand({ prisma: second, userId: duplicate!, command: { operation: "reconcile" } });
      expect(wire.owner).not.toHaveProperty("allowanceBeneficiaryMemberId");
      await retireHostedRuntime({ prisma: first, identity: initialIdentity });
      expect(await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: initialIdentity,
        runnerContainerName: launch.runnerContainerName })).toBe(true);

      const next = await claimHostedRuntime({ prisma: second, userId: duplicate!, processingMode: "default", now });
      if (next.status === "blocked") throw new Error("Synthetic successor admission failed.");
      expect(next.status).toBe("claimed");
      expect(next.owner.generation).toBe(firstClaim.owner.generation + 1n);
      expect(next.owner.allowanceBeneficiaryMemberId).toBe(duplicate);

      // Completion accounting retains the beneficiary after game access ends.
      await observer.game.update({ where: { id: game.id }, data: { status: "void", } });
      const nextIdentity = identity(next.owner);
      const frozen = await first.$transaction(tx => requireHostedRuntimeOwnerTx(tx, nextIdentity));
      expect(frozen.allowanceBeneficiaryMemberId).toBe(duplicate);
      await expect(first.$transaction(tx => requireHostedRuntimeOwnerTx(tx, initialIdentity)))
        .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });

      await retireHostedRuntime({ prisma: first, identity: nextIdentity });
      await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: nextIdentity, runnerContainerName: null });
      await observer.hostedMember.update({ where: { id: firstPlayer! }, data: { billingStatus: "active" } });
      const ordinary = await claimHostedRuntime({ prisma: second, userId: duplicate!, processingMode: "default", now });
      expect(ordinary).toMatchObject({ status: "claimed", owner: { allowanceBeneficiaryMemberId: null } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { frozenSpent: 7_500_000n, sourceSpent: 0n, sourceDenied: false, allowed: false },
    { frozenSpent: 0n, sourceSpent: 0n, sourceDenied: false, allowed: true },
    { frozenSpent: 0n, sourceSpent: 7_500_000n, sourceDenied: false, allowed: false },
    { frozenSpent: 0n, sourceSpent: 0n, sourceDenied: true, allowed: false },
  ])("checks frozen funding before first launch ($frozenSpent / $sourceSpent / $sourceDenied)", async scenario => {
    vi.stubEnv("MURPH_GAME_ENABLED", "true");
    const now = new Date();
    try {
      const { primary, duplicate, firstPlayer, game } = await gameFundingRooms(now);
      const claimed = await claimHostedRuntime({ prisma: first, userId: duplicate, processingMode: "default", now });
      if (claimed.status === "blocked") throw new Error("Synthetic game room admission failed.");
      expect(claimed.owner.allowanceBeneficiaryMemberId).toBe(primary);
      const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      await observer.hostedAiUsagePeriod.createMany({ data: [
        { memberId: primary, spentUsdMicros: scenario.frozenSpent },
        { memberId: duplicate, spentUsdMicros: scenario.sourceSpent },
      ].map(row => ({ ...row, periodStart, periodEnd, billingPlanCode: "launch_monthly", limitUsdMicros: 7_500_000n })) });

      // Between claim and workspace preparation, ordinary sponsorship and a
      // different primary would otherwise select a different allowance.
      await observer.hostedMember.update({ where: { id: firstPlayer }, data: { billingStatus: "active" } });
      await observer.game.update({ where: { id: game.id }, data: { chatContainerMemberId: duplicate } });
      const sourceGate = await readHostedAiUsageGate({ memberId: duplicate, now, prisma: observer });
      expect(sourceGate.allowed).toBe(scenario.sourceSpent === 0n);
      const launch = { prisma: first, identity: identity(claimed.owner), runnerContainerName: "synthetic-race-runner",
        workspaceVersion: "1", providerEgressTokenHash: null,
        platformAiUsageAllowed: sourceGate.allowed && !scenario.sourceDenied };
      const prepared = await prepareHostedRuntimeLaunch(launch);
      expect(prepared.platformAiUsageAllowed).toBe(scenario.allowed);
      expect(prepared.allowanceBeneficiaryMemberId).toBe(primary);
      const effect = await executeHostedRuntimeOwnerCommand({ prisma: second, userId: duplicate, command: {
        operation: "authorize_effect", attemptId: launch.identity.attemptId, generation: launch.identity.generation,
        runnerContainerName: launch.runnerContainerName, managedAi: true,
      } });
      expect(effect.status).toBe(scenario.allowed ? "authorized" : "blocked");
      if (!scenario.allowed) {
        await observer.hostedAiUsagePeriod.update({ where: { memberId_periodStart: { memberId: primary, periodStart } },
          data: { spentUsdMicros: 0n } });
        expect((await prepareHostedRuntimeLaunch({ ...launch, platformAiUsageAllowed: true })).platformAiUsageAllowed).toBe(false);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("authorizes both provider identities with one fresh statement and no transaction", async () => {
    const userId = await member();
    await claim(userId);
    const expected = await observer.hostedRuntimeOwner.update({ where: { userId }, data: {
      generation: 9007199254740993n, workspaceVersion: 9007199254740995n,
      runnerContainerName: "synthetic-provider-slot", providerEgressTokenHash: "a".repeat(64),
      platformAiUsageAllowed: true,
    } });
    const raw = vi.spyOn(second, "$queryRaw");
    const transaction = vi.spyOn(second, "$transaction");
    try {
      expect(await authorizeHostedRuntimeProvider({ prisma: second, userId,
        runnerContainerName: null, providerEgressTokenHash: "a".repeat(64), providerKind: "linq",
      })).toEqual({ cutover: "postgres", owner: expected });
      expect(raw).toHaveBeenCalledTimes(1);
      raw.mockClear();
      expect(await executeHostedRuntimeOwnerCommand({ prisma: second, userId, command: {
        operation: "authorize_effect", ...identity(expected), runnerContainerName: null, managedAi: true,
      } })).toMatchObject({ status: "authorized", owner: {
        generation: expected.generation.toString(), workspaceVersion: expected.workspaceVersion!.toString(),
      } });
      expect(raw).toHaveBeenCalledTimes(1);
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      raw.mockRestore();
      transaction.mockRestore();
    }
  });

  it("does not serialize provider reads behind unrelated member and owner locks", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    await prepareHostedRuntimeLaunch({ prisma: first, identity: runtime,
      runnerContainerName: "synthetic-provider-slot", workspaceVersion: "0",
      platformAiUsageAllowed: true, providerEgressTokenHash: "a".repeat(64) });
    const locked = deferred();
    const release = deferred();
    const holding = first.$transaction(async tx => {
      await requireHostedRuntimeOwnerTx(tx, runtime);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        authorizeHostedRuntimeProvider({ prisma: second, userId, runnerContainerName: null,
          providerEgressTokenHash: "a".repeat(64), providerKind: "linq" }),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("Provider authorization waited on an unrelated row lock.")), 1_000); }),
      ]);
      expect(result.owner).toMatchObject({ attemptId: runtime.attemptId });
    } finally {
      clearTimeout(timeout);
      release.resolve();
      await holding;
    }
    await retireHostedRuntime({ prisma: first, identity: runtime });
    expect(await authorizeHostedRuntimeProvider({ prisma: second, userId, runnerContainerName: null,
      providerEgressTokenHash: "a".repeat(64), providerKind: "linq" })).toMatchObject({ owner: null });
    await expect(executeHostedRuntimeOwnerCommand({ prisma: second, userId, command: {
      operation: "authorize_effect", ...runtime, runnerContainerName: null, managedAi: false,
    } })).rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
  });

  it("checks callback preflight in one statement without waiting on publication locks", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const locked = deferred();
    const release = deferred();
    const holding = first.$transaction(async tx => {
      await requireHostedRuntimeOwnerTx(tx, runtime);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const raw = vi.spyOn(second, "$queryRaw");
    const transaction = vi.spyOn(second, "$transaction");
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        requireHostedRuntimeCallback(second, userId, runtime),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Callback preflight waited on publication locks.")), 1_000);
        }),
      ]);
      expect(raw).toHaveBeenCalledTimes(1);
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      clearTimeout(timeout);
      release.resolve();
      await holding;
      raw.mockRestore();
      transaction.mockRestore();
    }
    await retireHostedRuntime({ prisma: first, identity: runtime });
    await expect(requireHostedRuntimeCallback(second, userId, runtime))
      .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
  });

  it("keeps callback identity, deletion and phase boundaries fail-closed", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    for (const wrong of [null, { ...runtime, userId: "other" },
      { ...runtime, attemptId: "rt_wrong" }, { ...runtime, generation: "999" }]) {
      await expect(requireHostedRuntimeCallback(second, userId, wrong))
        .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
    }
    await prepareHostedRuntimeLaunch({ prisma: first, identity: runtime,
      runnerContainerName: "synthetic-callback-boundaries", workspaceVersion: "0",
      providerEgressTokenHash: null, platformAiUsageAllowed: true });
    for (const phase of ["starting", "active", "retiring", "idle"]) {
      await observer.hostedRuntimeOwner.update({ where: { userId },
        data: { phase, attemptId: phase === "idle" ? null : runtime.attemptId } });
      if (phase === "starting" || phase === "active") {
        await expect(requireHostedRuntimeCallback(second, userId, runtime)).resolves.toBeUndefined();
      } else {
        await expect(requireHostedRuntimeCallback(second, userId, runtime))
          .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
      }
    }
    await observer.hostedRuntimeOwner.update({ where: { userId },
      data: { phase: "active", attemptId: runtime.attemptId } });
    await observer.hostedMember.delete({ where: { id: userId } });
    await expect(requireHostedRuntimeCallback(second, userId, runtime))
      .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
  });

  it.each(["cold", "retained", "existing"] as const)("admits a %s runtime without redundant policy or routing reads", async state => {
    const userId = await member();
    if (state === "retained") {
      await observer.hostedRuntimeOwner.create({ data: {
        userId, runnerContainerName: "synthetic-retained-query-count",
        allocationId: "synthetic-retained-allocation",
      } });
    } else if (state === "existing") {
      await claim(userId);
    }
    const operations: PrismaOperationTiming[] = [];
    const result = await runWithPrismaOperationTimings(operations, () => executeHostedRuntimeOwnerCommand({
      prisma: first, userId, command: { operation: "claim", processingMode: "default" },
    }));
    expect(result).toMatchObject({ cutover: "postgres", status: state === "existing" ? "existing" : "claimed" });
    if (state === "retained") expect(result.owner?.runnerContainerName).toBe("synthetic-retained-query-count");
    // Explicit Prisma operations; transaction begin/commit and HTTP authentication are excluded.
    expect(operations).toHaveLength(state === "existing" ? 3 : 4);
  });

  it("uses the locked route for target selection and launch preparation", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const runnerContainerName = "synthetic-launch-query-count";
    const commands = [
      { operation: "select_target" as const, ...runtime, runnerContainerName },
      { operation: "prepare_launch" as const, ...runtime, runnerContainerName, workspaceVersion: "0",
        providerEgressTokenHash: null, platformAiUsageAllowed: true, processingMode: "default" as const },
    ];
    for (const command of commands) {
      const operations: PrismaOperationTiming[] = [];
      const result = await runWithPrismaOperationTimings(operations, () => executeHostedRuntimeOwnerCommand({
        prisma: first, userId, command,
      }));
      expect(result).toMatchObject({ cutover: "postgres", status: "updated", owner: { runnerContainerName } });
      expect(operations, command.operation).toHaveLength(2);
    }
  });

  it("routes and authorizes a provider in one statement snapshot", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const tokenHash = "c".repeat(64);
    await prepareHostedRuntimeLaunch({ prisma: first, identity: runtime,
      runnerContainerName: "synthetic-provider-query-count", workspaceVersion: "0",
      platformAiUsageAllowed: true, providerEgressTokenHash: tokenHash });
    const operations: PrismaOperationTiming[] = [];
    const result = await runWithPrismaOperationTimings(operations, () => executeHostedRuntimeOwnerCommand({
      prisma: first, userId, command: { operation: "authorize_provider", runnerContainerName: null,
        providerEgressTokenHash: tokenHash, providerKind: "linq" },
    }));
    expect(result).toMatchObject({ cutover: "postgres", status: "authorized", owner: { attemptId: runtime.attemptId } });
    expect(operations.map(operation => operation.key)).toEqual(["$queryRaw"]);
  });

  it("drains 200 eligible snapshot/replica candidates within the configured cron hour", async () => {
    const config = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8")) as {
      crons: Array<{ path: string; schedule: string }>;
    };
    const crons = config.crons.filter(cron =>
      cron.path === "/api/internal/hosted-execution/retention/external/cron");
    expect(crons).toHaveLength(1);
    const schedule = /^(\d+)-(\d+)\/(\d+) \* \* \* \*$/u.exec(crons[0]!.schedule);
    if (!schedule) throw new Error("Expected a staggered, every-N-minutes external retention cron.");
    const [start, end, step] = schedule.slice(1).map(Number);
    expect([start, end, step]).toEqual([2, 59, 5]);

    const userId = await member();
    // Keep this fixture's due dates before unrelated rows in the shared proof database.
    const hour = new Date("2020-01-01T00:00:00.000Z");
    const createdAt = new Date(hour.getTime() - 65 * 60_000);
    const replicaPrefix = await hostedBrowserVaultReplicaUserPrefix({ userId });
    const data = await Promise.all(Array.from({ length: 200 }, async (_, index) => {
      const snapshotId = `synthetic-cadence-${index}`;
      const kind = index % 2 === 0 ? "snapshot" : "replica";
      const objectKey = kind === "snapshot"
        ? await hostedWorkspaceSnapshotObjectKey({ userId, snapshotId })
        : `${replicaPrefix}${snapshotId}.enc`;
      return { userId, kind, resourceId: kind === "snapshot" ? snapshotId : objectKey,
        objectKey, createdAt, cleanupAt: hour };
    }));
    await observer.hostedRuntimeOrphan.createMany({ data });
    uploadRecovery.purge.mockReset().mockResolvedValue(undefined);
    try {
      const deletedPerRun: number[] = [];
      for (let minute = start!; minute <= end!; minute += step!) {
        const result = await runHostedRuntimeResourceCleanup({
          prisma: first, now: new Date(hour.getTime() + minute * 60_000),
        });
        expect(result).toMatchObject({ configured: true, failed: 0 });
        expect(result.deleted).toBeLessThanOrEqual(50);
        deletedPerRun.push(result.deleted);
        if (deletedPerRun.length === 1) {
          // The old hourly invocation can only clear 50 of these 200 candidates.
          expect(result.deleted).toBe(50);
          expect(await observer.hostedRuntimeOrphan.count({ where: { userId, purgedAt: null } })).toBe(150);
        }
      }
      expect(deletedPerRun).toHaveLength(12);
      expect(deletedPerRun.reduce((total, count) => total + count, 0)).toBe(200);
      expect(deletedPerRun[0]! * deletedPerRun.length).toBe(600);
      expect(uploadRecovery.purge).toHaveBeenCalledTimes(200);
      expect(await observer.hostedRuntimeOrphan.count({ where: { userId, purgedAt: null } })).toBe(0);
    } finally {
      uploadRecovery.purge.mockReset();
      await observer.hostedRuntimeOrphan.deleteMany({ where: { userId } });
    }
  });

  it("authorizes deletion for a member who never had a hosted runtime (a game-only player)", async () => {
    const userId = await member();
    expect(await observer.hostedRuntimeOwner.findUnique({ where: { userId } })).toBeNull();
    expect(await observer.hostedWorkspace.findUnique({ where: { userId } })).toBeNull();
    await observer.hostedMember.delete({ where: { id: userId } });

    expect(await executeHostedRuntimeOwnerCommand({ prisma: first, userId, command: { operation: "reconcile" } }))
      .toMatchObject({ cutover: "postgres", owner: null, status: "observed" });
    expect(await executeHostedRuntimeOwnerCommand({ prisma: first, userId, command: { operation: "deletion_ready" } }))
      .toMatchObject({ cutover: "postgres", status: "authorized" });
  });

  it("recovers uncertain media uploads by exact provider abort before deleted-member cleanup", async () => {
    const userId = await member();
    const owner = (await claim(userId)).owner;
    const current = identity(owner);
    const descriptor = { mediaId: "d".repeat(64), sha256: "e".repeat(64), mediaKind: "image" as const, byteSize: 4, expiresAt: null };
    await executeHostedRuntimeMediaCommand({ prisma: first, userId, command: {
      operation: "admit_put", ...current, descriptor, uploadId: "synthetic-recovery-upload", writeId: "synthetic-recovery-write",
    } });
    uploadRecovery.purge.mockReset();
    expect(await reconcileHostedRuntimeUploads({ prisma: first, now: new Date(), deadlineAtMs: Date.now() + 5_000, deletedUserId: userId })).toEqual({ recovered: 0, failed: 0 });
    expect(uploadRecovery.purge).not.toHaveBeenCalled();
    await retireHostedRuntime({ prisma: first, identity: current });
    await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: current, runnerContainerName: null });
    await observer.hostedMember.delete({ where: { id: userId } });
    expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(false);
    uploadRecovery.purge.mockRejectedValueOnce(new Error("synthetic uncertain abort"));
    expect(await reconcileHostedRuntimeUploads({ prisma: first, now: new Date(), deadlineAtMs: Date.now() + 5_000, deletedUserId: userId })).toEqual({ recovered: 0, failed: 1 });
    expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(false);
    uploadRecovery.purge.mockResolvedValueOnce(undefined);
    expect(await reconcileHostedRuntimeUploads({ prisma: first, now: new Date(), deadlineAtMs: Date.now() + 5_000, deletedUserId: userId })).toEqual({ recovered: 1, failed: 0 });
    expect(uploadRecovery.purge).toHaveBeenLastCalledWith({ userId, resource: {
      kind: "multipart", uploadId: "synthetic-recovery-upload", objectKey: (await observer.hostedRuntimeMedia.findUniqueOrThrow({ where: { userId_mediaId: { userId, mediaId: descriptor.mediaId } } })).objectKey,
    } });
    expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(true);
  });

  it.each(["foreground", "launch"] as const)("serializes background launch with foreground priority (%s wins)", async winner => {
    const userId = await member();
    const background = await claimHostedRuntime({ prisma: first, userId, processingMode: "system_mailbox" });
    if (background.status === "blocked") throw new Error("Expected admitted background work.");
    const original = identity(background.owner);
    const target = "synthetic-starting-background";
    await executeHostedRuntimeOwnerCommand({ prisma: first, userId, command: {
      operation: "select_target", ...original, runnerContainerName: target,
    } });
    const launch = (prisma: PrismaClient) => prepareHostedRuntimeLaunch({
      prisma, identity: original, runnerContainerName: target, workspaceVersion: "0",
      providerEgressTokenHash: null, platformAiUsageAllowed: true,
    });
    const locked = deferred();
    const release = deferred();
    const [firstPid, secondPid] = await Promise.all([backendPid(first), backendPid(second)]);
    const blocker = blockerClient.$transaction(async tx => {
      await lockHostedMemberRow(tx, userId);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const winnerResult = winner === "foreground" ? claim(userId, first) : launch(first);
    // Attach rejection handlers before releasing either transaction.
    const winnerSettled = Promise.allSettled([winnerResult]);
    let loserSettled: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await waitBlocked(observer, firstPid);
      const loserResult = winner === "foreground" ? launch(second) : claim(userId, second);
      loserSettled = Promise.allSettled([loserResult]);
      await waitBlocked(observer, secondPid);
    } finally {
      release.resolve();
      await Promise.all([blocker, winnerSettled, loserSettled]);
    }
    expect((await winnerSettled)[0]?.status).toBe("fulfilled");
    const current = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(current).toMatchObject({ attemptId: original.attemptId, runnerContainerName: target,
      phase: winner === "foreground" ? "retiring" : "starting",
      workspaceVersion: winner === "foreground" ? null : 0n,
    });
    const [loser] = await loserSettled!;
    if (winner === "launch") {
      expect(loser).toMatchObject({ status: "fulfilled", value: { status: "existing", owner: { phase: "starting", workspaceVersion: 0n } } });
    } else {
      expect(loser).toMatchObject({ status: "rejected", reason: { code: "HOSTED_RUNTIME_OWNER_STALE" } });
      expect(await recordHostedRuntimeAccepted({ prisma: first, identity: original })).toBe(false);
      expect((await claim(userId)).owner.phase).toBe("retiring");
      expect(await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: original, runnerContainerName: null })).toBe(false);
      expect(await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: original, runnerContainerName: target })).toBe(true);
      const successor = (await claim(userId)).owner;
      expect(successor.generation).toBe(background.owner.generation + 1n);
      expect(successor.processingMode).toBe("default");
      await expect(launch(second)).rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
    }
  });

  it("coalesces a foreground burst behind one exact background retirement and one successor", async () => {
    const userId = await member();
    const background = await claimHostedRuntime({ prisma: first, userId, processingMode: "system_mailbox" });
    if (background.status === "blocked") throw new Error("Expected admitted background work.");
    const original = identity(background.owner);
    const burst = () => Promise.all(Array.from({ length: 32 }, (_, index) => claim(userId, index % 2 ? first : second)));
    const retiring = await burst();
    for (const result of retiring) {
      expect(result).toMatchObject({ status: "existing", owner: { phase: "retiring", attemptId: original.attemptId, generation: 1n } });
    }
    // No target was selected, so exact null-target release is sufficient.
    expect(await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: original, runnerContainerName: null })).toBe(true);
    const successors = await burst();
    expect(successors.filter(result => result.status === "claimed")).toHaveLength(1);
    expect(new Set(successors.map(result => result.owner.attemptId)).size).toBe(1);
    for (const result of successors) expect(result.owner).toMatchObject({ generation: 2n, processingMode: "default", phase: "starting" });
  });

  it("leaves background startup alone for background claims and denied foreground admission", async () => {
    const userId = await member();
    const background = await claimHostedRuntime({ prisma: first, userId, processingMode: "system_mailbox" });
    expect(background.status).toBe("claimed");
    expect(await claimHostedRuntime({ prisma: second, userId, processingMode: "system_mailbox" }))
      .toMatchObject({ status: "existing", owner: { phase: "starting" } });
    await observer.hostedMember.update({ where: { id: userId }, data: { suspendedAt: new Date() } });
    expect(await claimHostedRuntime({ prisma: second, userId, processingMode: "default" }))
      .toMatchObject({ status: "blocked", reason: "admission" });
    expect(await observer.hostedRuntimeOwner.findUnique({ where: { userId } }))
      .toMatchObject({ phase: "starting", processingMode: "system_mailbox" });
  });

  it("serializes competing claims on independent connections", async () => {
    const userId = await member();
    const locked = deferred();
    const release = deferred();
    const [firstPid, secondPid] = await Promise.all([backendPid(first), backendPid(second)]);
    const blocker = blockerClient.$transaction(async (tx) => {
      await lockHostedMemberRow(tx, userId);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const a = claim(userId, first);
    const b = claim(userId, second);
    const settled = Promise.allSettled([a, b, blocker]);
    try {
      await Promise.all([waitBlocked(observer, firstPid), waitBlocked(observer, secondPid)]);
    } finally {
      release.resolve();
      await settled;
    }
    await blocker;
    const results = await Promise.all([a, b]);
    expect(results.map((r) => r.status).sort()).toEqual(["claimed", "existing"]);
    expect(results[0].owner.attemptId).toBe(results[1].owner.attemptId);
    expect(results[0].owner.generation).toBe(1n);
  });

  it("retains an uncertain exact target and rejects stale completion after replacement", async () => {
    const userId = await member();
    const original = identity((await claim(userId)).owner);
    await prepareHostedRuntimeLaunch({
      prisma: first, identity: original, runnerContainerName: "synthetic-slot-a",
      workspaceVersion: "0",
      platformAiUsageAllowed: true, providerEgressTokenHash: null,
    });
    expect(await recordHostedRuntimeAccepted({ prisma: first, identity: original })).toBe(true);
    expect(await retireHostedRuntime({ prisma: first, identity: original })).toBe(true);
    expect((await claim(userId, second)).status).toBe("existing");
    expect(await releaseHostedRuntimeAfterRetirement({
      prisma: first, identity: original, runnerContainerName: "synthetic-slot-wrong",
    })).toBe(false);
    expect(await releaseHostedRuntimeAfterRetirement({
      prisma: first, identity: original, runnerContainerName: "synthetic-slot-a",
    })).toBe(true);
    const successor = (await claim(userId, second)).owner;
    expect(successor.generation).toBe(2n);
    expect(await retireHostedRuntime({ prisma: first, identity: original, completed: true })).toBe(false);
    expect(await observer.hostedRuntimeOwner.findUnique({ where: { userId } })).toMatchObject({
      attemptId: successor.attemptId, phase: "starting",
    });
  });

  it("preserves the warm assignment across completed generations without restoring old authority", async () => {
    const userId = await member();
    const originalOwner = (await claim(userId)).owner;
    const original = identity(originalOwner);
    await prepareHostedRuntimeLaunch({
      prisma: first, identity: original, runnerContainerName: "synthetic-warm-slot",
      workspaceVersion: "0",
      platformAiUsageAllowed: true, providerEgressTokenHash: null,
    });
    expect(await releaseHostedRuntimeAfterCompletion({ prisma: first, identity: original, runnerContainerName: "synthetic-warm-slot" })).toBe(false);
    await retireHostedRuntime({ prisma: first, identity: original, completed: true });
    expect(await releaseHostedRuntimeAfterCompletion({ prisma: first, identity: original, runnerContainerName: "wrong-slot" })).toBe(false);
    expect(await releaseHostedRuntimeAfterCompletion({ prisma: first, identity: original, runnerContainerName: "synthetic-warm-slot" })).toBe(true);
    const successor = (await claim(userId, second)).owner;
    expect(successor.generation).toBe(originalOwner.generation + 1n);
    expect(successor.runnerContainerName).toBe("synthetic-warm-slot");
    expect(successor.allocationId).toBe(originalOwner.allocationId);
    expect(successor.platformAiUsageAllowed).toBe(false);
    expect(successor.workspaceVersion).toBeNull();
    expect(await retireHostedRuntime({ prisma: first, identity: original, completed: true })).toBe(false);
    expect(await releaseHostedRuntimeAfterCompletion({ prisma: first, identity: original, runnerContainerName: "synthetic-warm-slot" })).toBe(false);
    await expect(first.$transaction((tx) => requireHostedRuntimeOwnerTx(tx, original))).rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
  });

  it("keeps a stop in flight cold through completion retries until exact physical release", async () => {
    const { userId, owner, runtime, target, send } = await launchedRuntime();
    expect(await send({ operation: "retire", ...runtime, completed: false })).toMatchObject({ status: "updated" });
    const cold = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(cold).toMatchObject({ phase: "retiring", completedAt: null, platformAiUsageAllowed: false,
      allocationId: owner.allocationId, runnerContainerName: target });
    for (const command of [
      { operation: "complete", ...runtime, settledRunnerContainerName: null, immediateRecheckRequested: false },
      { operation: "complete", ...runtime, settledRunnerContainerName: target, immediateRecheckRequested: false },
      { operation: "release_completed", ...runtime, runnerContainerName: target },
      { operation: "retire", ...runtime, completed: true },
    ] satisfies HostedRuntimeOwnerCommand[]) {
      expect(await send(command)).toMatchObject({ status: "stale" });
      expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(cold);
    }
    expect(await claim(userId, second)).toMatchObject({ status: "existing", owner: {
      generation: owner.generation, attemptId: runtime.attemptId, phase: "retiring",
    } });
    // A lost stop acknowledgement must leave destruction authorized on retry.
    expect(await send({ operation: "retire", ...runtime, completed: false })).toMatchObject({ status: "updated" });
    expect(await send({ operation: "release", ...runtime, runnerContainerName: "synthetic-wrong-slot" }))
      .toMatchObject({ status: "stale" });
    expect(await send({ operation: "release", ...runtime, runnerContainerName: target })).toMatchObject({ status: "updated" });
    const successor = (await claim(userId, second)).owner;
    expect(successor).toMatchObject({ generation: owner.generation + 1n, runnerContainerName: null, completedAt: null });
    expect(successor.allocationId).not.toBe(owner.allocationId);
    expect(await send({ operation: "complete", ...runtime, settledRunnerContainerName: target, immediateRecheckRequested: false }))
      .toMatchObject({ status: "stale" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(successor);
  });

  it("keeps a settled warm assignment safe from an old stop before and after reuse", async () => {
    const { userId, owner, runtime, target, send } = await launchedRuntime();
    expect(await send({ operation: "complete", ...runtime, settledRunnerContainerName: target, immediateRecheckRequested: false }))
      .toMatchObject({ status: "updated" });
    const idle = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(idle).toMatchObject({ phase: "idle", runnerContainerName: target, allocationId: owner.allocationId });
    expect(await send({ operation: "complete", ...runtime, settledRunnerContainerName: null, immediateRecheckRequested: false }))
      .toMatchObject({ status: "stale", owner: {
        generation: runtime.generation, attemptId: null, phase: "idle", completedAt: expect.any(String),
      } });
    expect(await send({ operation: "retire", ...runtime, completed: false })).toMatchObject({ status: "stale" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(idle);
    const successor = (await claim(userId, second)).owner;
    expect(successor).toMatchObject({ generation: owner.generation + 1n, runnerContainerName: target, allocationId: owner.allocationId });
    expect(await send({ operation: "complete", ...runtime, settledRunnerContainerName: null, immediateRecheckRequested: false }))
      .toMatchObject({ status: "stale", owner: {
        generation: successor.generation.toString(), attemptId: successor.attemptId, phase: "starting", completedAt: null,
      } });
    expect(await send({ operation: "retire", ...runtime, completed: false })).toMatchObject({ status: "stale" });
    expect(await send({ operation: "release", ...runtime, runnerContainerName: target })).toMatchObject({ status: "stale" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(successor);
  });

  it.each(["target_retired", "release"] as const)("destroys a warm receipt after an uncertain outer response through %s", async operation => {
    const { userId, owner, runtime, target, send } = await launchedRuntime();
    const prefix = await hostedBrowserVaultReplicaUserPrefix({ userId });
    await executeHostedRuntimeReplicaPutCommand({ prisma: first, userId, command: {
      operation: "admit", ...runtime, writeId: "synthetic-retirement-drain", objectKey: `${prefix}single.json`,
    } });
    expect(await send({ operation: "complete", ...runtime, settledRunnerContainerName: null, immediateRecheckRequested: false }))
      .toMatchObject({ status: "updated" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } }))
      .toMatchObject({ phase: "retiring", completedAt: expect.any(Date) });
    expect(await send({ operation: "retire", ...runtime, completed: false })).toMatchObject({ status: "updated" });
    const cold = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(cold).toMatchObject({ phase: "retiring", completedAt: null, allocationId: owner.allocationId, runnerContainerName: target });
    for (const command of [
      { operation: "complete", ...runtime, settledRunnerContainerName: target, immediateRecheckRequested: false },
      { operation: "release_completed", ...runtime, runnerContainerName: target },
      { operation: "retire", ...runtime, completed: true },
    ] satisfies HostedRuntimeOwnerCommand[]) {
      expect(await send(command)).toMatchObject({ status: "stale" });
      expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(cold);
    }
    expect(await observer.hostedRuntimePutDrain.findFirstOrThrow({ where: { userId } })).toMatchObject({ drainUntil: null });
    const release = operation === "target_retired"
      ? { operation, runnerContainerName: target }
      : { operation, ...runtime, runnerContainerName: target };
    expect(await send(release)).toMatchObject({ status: "updated" });
    const idle = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(idle).toMatchObject({ phase: "idle", runnerContainerName: null, allocationId: null });
    const drains = await observer.hostedRuntimePutDrain.findMany({ where: { userId } });
    expect(drains).toHaveLength(1);
    expect(drains[0]).toMatchObject({ drainUntil: expect.any(Date), completedAt: null });
    expect(await send(release)).toMatchObject({ status: "stale" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(idle);
    expect(await observer.hostedRuntimePutDrain.findMany({ where: { userId } })).toEqual(drains);
    const successor = (await claim(userId, second)).owner;
    expect(successor).toMatchObject({ generation: owner.generation + 1n, runnerContainerName: null, completedAt: null });
    expect(successor.allocationId).not.toBe(owner.allocationId);
  });

  it.each(["consent_revoked", "member_deleted"] as const)("allows destruction of a warm owner after %s", async restriction => {
    const { userId, runtime, target, send } = await launchedRuntime();
    expect(await send({ operation: "complete", ...runtime, settledRunnerContainerName: null, immediateRecheckRequested: false }))
      .toMatchObject({ status: "updated" });
    if (restriction === "consent_revoked") {
      await revokeHostedConsentScope({ prisma: observer, memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE });
    } else {
      await observer.hostedMember.delete({ where: { id: userId } });
    }
    expect(await send({ operation: "retire", ...runtime, completed: false })).toMatchObject({ status: "updated" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } }))
      .toMatchObject({ phase: "retiring", completedAt: null, runnerContainerName: target });
    expect(await send({ operation: "target_retired", runnerContainerName: target })).toMatchObject({ status: "updated" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } }))
      .toMatchObject({ phase: "idle", runnerContainerName: null, allocationId: null });
    if (restriction === "member_deleted") expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(true);
  });

  // Settled complete is the production warm release; release_completed stays on the wire.
  it.each([
    ["destruction", "complete"], ["warm_release", "complete"],
    ["destruction", "release_completed"], ["warm_release", "release_completed"],
  ] as const)("serializes warm release and destruction with %s first through %s", async (winner, operation) => {
    const { userId, owner, runtime, target, send } = await launchedRuntime();
    expect(await send({ operation: "complete", ...runtime, settledRunnerContainerName: null, immediateRecheckRequested: false }))
      .toMatchObject({ status: "updated" });
    const destroy = { operation: "retire" as const, ...runtime, completed: false };
    const warmRelease: HostedRuntimeOwnerCommand = operation === "complete"
      ? { operation, ...runtime, settledRunnerContainerName: target, immediateRecheckRequested: false }
      : { operation, ...runtime, runnerContainerName: target };
    const locked = deferred();
    const release = deferred();
    const [firstPid, secondPid] = await Promise.all([backendPid(first), backendPid(second)]);
    const blocker = blockerClient.$transaction(async tx => {
      await tx.$queryRaw`SELECT user_id FROM hosted_runtime_owner WHERE user_id = ${userId} FOR UPDATE`;
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const winnerSettled = Promise.allSettled([send(winner === "destruction" ? destroy : warmRelease, first)]);
    let loserSettled: typeof winnerSettled | undefined;
    try {
      await waitBlocked(observer, firstPid);
      loserSettled = Promise.allSettled([send(winner === "destruction" ? warmRelease : destroy, second)]);
      await waitBlocked(observer, secondPid);
    } finally {
      release.resolve();
      await Promise.all([blocker, winnerSettled, loserSettled]);
    }
    expect((await winnerSettled)[0]).toMatchObject({ status: "fulfilled", value: { status: "updated" } });
    expect((await loserSettled!)[0]).toMatchObject({ status: "fulfilled", value: { status: "stale" } });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toMatchObject({
      phase: winner === "destruction" ? "retiring" : "idle",
      attemptId: winner === "destruction" ? runtime.attemptId : null,
      completedAt: winner === "destruction" ? null : expect.any(Date),
      allocationId: owner.allocationId, runnerContainerName: target,
    });
  });

  it("leaves a live owner unchanged when settled completion names the wrong target", async () => {
    const { userId, runtime, send } = await launchedRuntime();
    const before = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(before).toMatchObject({ phase: "active", completedAt: null, platformAiUsageAllowed: true });
    expect(await send({ operation: "complete", ...runtime, settledRunnerContainerName: "synthetic-wrong-slot", immediateRecheckRequested: false }))
      .toMatchObject({ status: "stale" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(before);
  });

  it("rejects destructive retirement for a different attempt or generation without changing the owner", async () => {
    const { userId, runtime, send } = await launchedRuntime();
    const before = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    for (const wrong of [{ ...runtime, attemptId: "synthetic-wrong-attempt" },
      { ...runtime, generation: (BigInt(runtime.generation) - 1n).toString() }]) {
      expect(await send({ operation: "retire", ...wrong, completed: false })).toMatchObject({ status: "stale" });
      expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(before);
    }
  });

  it("keeps a cold null target stale for early completion until exact null release", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const send = (command: HostedRuntimeOwnerCommand) => executeHostedRuntimeOwnerCommand({ prisma: first, userId, command });
    expect(await send({ operation: "retire", ...runtime, completed: false })).toMatchObject({ status: "updated" });
    const cold = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(cold).toMatchObject({ phase: "retiring", completedAt: null, runnerContainerName: null });
    expect(await send({ operation: "complete", ...runtime, settledRunnerContainerName: null, immediateRecheckRequested: false }))
      .toMatchObject({ status: "stale" });
    expect(await send({ operation: "release_completed", ...runtime, runnerContainerName: "synthetic-wrong-slot" }))
      .toMatchObject({ status: "stale" });
    expect(await send({ operation: "release", ...runtime, runnerContainerName: "synthetic-wrong-slot" }))
      .toMatchObject({ status: "stale" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(cold);
    expect(await send({ operation: "release", ...runtime, runnerContainerName: null })).toMatchObject({ status: "updated" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } }))
      .toMatchObject({ phase: "idle", allocationId: null, runnerContainerName: null });
  });

  it("preserves the first completion timestamp on repeated completed retirement", async () => {
    const { userId, runtime, send } = await launchedRuntime();
    expect(await send({ operation: "retire", ...runtime, completed: true })).toMatchObject({ status: "updated" });
    const warm = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(warm).toMatchObject({ phase: "retiring", completedAt: expect.any(Date) });
    expect(await send({ operation: "retire", ...runtime, completed: true })).toMatchObject({ status: "updated" });
    expect((await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).completedAt).toEqual(warm.completedAt);
  });

  it("records early completion without releasing the live invocation or retaining effect authority", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const runnerContainerName = "synthetic-early-completion-slot";
    const providerEgressTokenHash = "e".repeat(64);
    await prepareHostedRuntimeLaunch({ prisma: first, identity: runtime, runnerContainerName,
      workspaceVersion: "0",
      platformAiUsageAllowed: true, providerEgressTokenHash });
    await recordHostedRuntimeAccepted({ prisma: first, identity: runtime });

    expect(await executeHostedRuntimeOwnerCommand({ prisma: first, userId, command: {
      operation: "complete", ...runtime, settledRunnerContainerName: null, immediateRecheckRequested: false,
    } })).toMatchObject({ cutover: "postgres", status: "updated" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toMatchObject({
      phase: "retiring", attemptId: runtime.attemptId, generation: BigInt(runtime.generation),
      runnerContainerName, completedAt: expect.any(Date), platformAiUsageAllowed: false,
    });
    expect((await claim(userId, second)).status).toBe("existing");
    expect(await authorizeHostedRuntimeProvider({ prisma: second, userId, runnerContainerName: null,
      providerEgressTokenHash, providerKind: "openai" })).toMatchObject({ owner: null });
    await expect(second.$transaction(tx => requireHostedRuntimeOwnerTx(tx, runtime)))
      .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });

    await executeHostedRuntimeOwnerCommand({ prisma: first, userId, command: {
      operation: "complete", ...runtime, settledRunnerContainerName: "synthetic-wrong-slot", immediateRecheckRequested: false,
    } });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toMatchObject({
      phase: "retiring", attemptId: runtime.attemptId, runnerContainerName,
    });
  });

  it("settles completion once while retaining the warm assignment and uncertain upload obligations", async () => {
    const userId = await member();
    const originalOwner = (await claim(userId)).owner;
    const runtime = identity(originalOwner);
    const runnerContainerName = "synthetic-completed-warm-slot";
    await prepareHostedRuntimeLaunch({ prisma: first, identity: runtime, runnerContainerName,
      workspaceVersion: "0",
      platformAiUsageAllowed: true, providerEgressTokenHash: "f".repeat(64) });
    const prefix = await hostedBrowserVaultReplicaUserPrefix({ userId });
    await executeHostedRuntimeReplicaPutCommand({ prisma: first, userId, command: {
      operation: "admit", ...runtime, writeId: "synthetic-completion-single", objectKey: `${prefix}single.json`,
    } });
    await executeHostedRuntimeReplicaPutCommand({ prisma: first, userId, command: {
      operation: "admit", ...runtime, writeId: "synthetic-completion-multipart", objectKey: `${prefix}multipart.json`,
      multipart: { objectKey: `${prefix}multipart.json`, uploadId: "synthetic-completion-upload" },
    } });
    const command = { operation: "complete" as const, ...runtime, settledRunnerContainerName: runnerContainerName,
      immediateRecheckRequested: true };

    // The native result and recovery callback can race after early completion.
    expect(await executeHostedRuntimeOwnerCommand({ prisma: first, userId, command: {
      ...command, settledRunnerContainerName: null,
    } })).toMatchObject({ status: "updated" });
    const releases = await Promise.all([first, second].map(prisma =>
      executeHostedRuntimeOwnerCommand({ prisma, userId, command }),
    ));
    expect(releases.map(result => result.status).sort()).toEqual(["stale", "updated"]);
    const completedOwner = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(completedOwner).toMatchObject({
      phase: "idle", attemptId: null, allocationId: originalOwner.allocationId, runnerContainerName,
      processingMode: null, workspaceVersion: null,
      providerEgressTokenHash: null, platformAiUsageAllowed: false, completedAt: expect.any(Date),
    });
    const drains = await observer.hostedRuntimePutDrain.findMany({ where: { userId }, orderBy: { writeId: "asc" } });
    expect(drains).toHaveLength(2);
    expect(drains[0]).toMatchObject({ writeId: "replica:synthetic-completion-multipart",
      completedAt: null, drainUntil: null, uploadId: "synthetic-completion-upload" });
    expect(drains[1]).toMatchObject({ writeId: "replica:synthetic-completion-single",
      completedAt: null, drainUntil: expect.any(Date) });

    // A lost response can replay the command without renewing drains or restoring authority.
    expect(await executeHostedRuntimeOwnerCommand({ prisma: second, userId, command }))
      .toMatchObject({ status: "stale" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(completedOwner);
    expect(await observer.hostedRuntimePutDrain.findMany({ where: { userId }, orderBy: { writeId: "asc" } })).toEqual(drains);

    const successor = (await claim(userId, second)).owner;
    expect(successor).toMatchObject({
      generation: originalOwner.generation + 1n, runnerContainerName, allocationId: originalOwner.allocationId,
    });
    expect(await executeHostedRuntimeOwnerCommand({ prisma: first, userId, command }))
      .toMatchObject({ status: "stale" });
    expect(await executeHostedRuntimeOwnerCommand({ prisma: first, userId, command: {
      ...command, settledRunnerContainerName: null,
    } })).toMatchObject({ status: "stale" });
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(successor);
  });

  it.each(["snapshot_create", "snapshot_record_replaced"] as const)("rejects a replaced snapshot outside the caller namespace on %s", async operation => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const session = await snapshotSession(runtime);
    const objectKey = `users/zzzz/workspace-snapshots/${session.snapshotId}.snapshot.enc`;
    const ref = { schema: HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA, userId, snapshotId: session.snapshotId,
      objectKey, createdAt: session.createdAt, upload: "direct-r2-presigned-put" as const,
      encryption: { ...session.encryption, aad: { ...session.encryption.aad, objectKey }, ivBase64: Buffer.alloc(12).toString("base64url") },
      archive: { compression: "zstd" as const, format: "tar" as const, encryptedByteSize: 128,
        encryptedObjectSha256: "a".repeat(64), plaintextArchiveSha256: "b".repeat(64), fileCount: 2, totalPlainBytes: 256 } };
    if (operation === "snapshot_record_replaced") await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { operation: "snapshot_create", session } });
    const before = await observer.hostedRuntimeSnapshotUpload.findUnique({ where: { userId } });
    const command = operation === "snapshot_create" ? { operation, session: { ...session, replacedSnapshotRef: ref } }
      : { operation, expectedSession: session, replacedSnapshotRef: ref };
    const error = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command }).catch(error => error);
    const response = createJsonErrorResponse(error, { internalMessage: "Snapshot failed.", logMessage: "Snapshot failed." });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: "Invalid request." } });
    expect(await observer.hostedRuntimeSnapshotUpload.findUnique({ where: { userId } })).toEqual(before);
  });

  it.each(["snapshot_create", "snapshot_admit_put"] as const)("rejects malformed snapshot ids on %s", async operation => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const session = await snapshotSession(runtime);
    session.snapshotId = "bad:id";
    session.encryption.aad.snapshotId = "bad:id";
    const command = operation === "snapshot_create" ? { operation, session } : { operation, expectedSession: session, expiresAt: session.expiresAt, drainUntil: session.expiresAt };
    const error = await Promise.resolve().then(() => executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: parseInput(command, parseHostedRuntimeSnapshotCommand) })).catch(error => error);
    expect(error).toBeInstanceOf(RequestInputError);
    const response = createJsonErrorResponse(error, { internalMessage: "Snapshot failed.", logMessage: "Snapshot failed." });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: "Invalid request." } });
    expect(await observer.hostedRuntimeSnapshotUpload.findUnique({ where: { userId } })).toBeNull();
  });

  it.each(["admit", "admit_batch"] as const)("rejects replica keys without a root suffix on %s", async operation => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const objectKey = `${await hostedBrowserVaultReplicaUserPrefix({ userId })}replica`;
    const upload = { objectKey, writeId: "synthetic-write", uploadId: "synthetic-upload" };
    const command = operation === "admit_batch" ? { operation, ...runtime, objectKey, uploads: [upload] }
      : { operation, ...runtime, objectKey, writeId: upload.writeId, multipart: upload };
    const error = await Promise.resolve().then(() => executeHostedRuntimeReplicaPutCommand({ prisma: first, userId, command: parseInput(command, parseHostedRuntimeReplicaPutCommand) })).catch(error => error);
    expect(error).toBeInstanceOf(RequestInputError);
    const response = createJsonErrorResponse(error, { internalMessage: "Replica failed.", logMessage: "Replica failed." });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: "Invalid request." } });
    expect(await observer.hostedRuntimePutDrain.count({ where: { userId } })).toBe(0);
  });

  it.each(["snapshot", "replica"])("keeps %s transaction failures as server errors", async kind => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const session = await snapshotSession(runtime);
    const objectKey = `${await hostedBrowserVaultReplicaUserPrefix({ userId })}replica.json`;
    const failure = new TypeError("Synthetic database failure.");
    const prisma = { $transaction: vi.fn(async () => { throw failure; }) } as never;
    const error = await (kind === "snapshot"
      ? executeHostedRuntimeSnapshotCommand({ prisma, userId, command: { operation: "snapshot_create", session } })
      : executeHostedRuntimeReplicaPutCommand({ prisma, userId, command: { operation: "admit_batch", ...runtime, objectKey, uploads: [{ objectKey, writeId: "synthetic-write", uploadId: "synthetic-upload" }] } })).catch(error => error);
    expect(error).toBe(failure);
    expect(createJsonErrorResponse(error, { internalMessage: "Resource failed.", logMessage: "Resource failed." }).status).toBe(500);
  });

  it.each(["snapshot_create", "snapshot_record_replaced", "stored"] as const)("distinguishes %s replaced-snapshot identity from stored corruption", async (operation) => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const session = await snapshotSession(runtime);
    const foreign = await snapshotSession({ ...runtime, userId: "synthetic_other_member" });
    const replacedSnapshotRef = {
      schema: HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA,
      userId: foreign.userId, snapshotId: foreign.snapshotId, objectKey: foreign.objectKey,
      createdAt: foreign.createdAt,
      encryption: { ...foreign.encryption, aad: { ...foreign.encryption.aad }, ivBase64: Buffer.alloc(12).toString("base64url") },
      upload: "direct-r2-presigned-put" as const,
      archive: { compression: "zstd" as const, format: "tar" as const,
        encryptedByteSize: 128, encryptedObjectSha256: "a".repeat(64),
        plaintextArchiveSha256: "b".repeat(64), fileCount: 5, totalPlainBytes: 256 },
    };
    if (operation !== "snapshot_create") {
      await executeHostedRuntimeSnapshotCommand({ prisma: first, userId,
        command: { operation: "snapshot_create", session } });
    }
    if (operation === "stored") {
      await observer.hostedRuntimeSnapshotUpload.update({ where: { userId }, data: { replacedSnapshotRef } });
    }
    const before = await observer.hostedRuntimeSnapshotUpload.findUnique({ where: { userId } });
    const orphansBefore = await observer.hostedRuntimeOrphan.count({ where: { userId } });
    const command = operation === "snapshot_create"
      ? { operation, session: { ...session, replacedSnapshotRef } }
      : operation === "snapshot_record_replaced"
        ? { operation, expectedSession: session, replacedSnapshotRef }
        : { operation: "snapshot_delete" as const, ...runtime, snapshotId: session.snapshotId };
    const error = await Promise.resolve().then(() => executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: parseInput(command, parseHostedRuntimeSnapshotCommand) }))
      .then(() => { throw new Error("Expected snapshot rejection."); }, error => error);
    const response = createJsonErrorResponse(error, { internalMessage: "snapshot failed", logMessage: "snapshot failed" });
    expect(response.status).toBe(operation === "stored" ? 500 : 400);
    expect(await response.json()).toEqual({ error: operation === "stored"
      ? { code: "INTERNAL_ERROR", message: "Internal error." }
      : { code: "INVALID_REQUEST", message: "Invalid request." } });
    expect(await observer.hostedRuntimeSnapshotUpload.findUnique({ where: { userId } })).toEqual(before);
    expect(await observer.hostedRuntimeOrphan.count({ where: { userId } })).toBe(orphansBefore);
  });

  it("keeps an upload capability drain and orphan obligation after session and member deletion", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const session = await snapshotSession(runtime);
    const created = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { operation: "snapshot_create", session } });
    expect(created.applied).toBe(true);
    expect((await executeHostedRuntimeSnapshotCommand({ prisma: second, userId, command: { operation: "snapshot_create", session } })).applied).toBe(true);
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const drainUntil = new Date(Date.now() + 120_000).toISOString();
    expect((await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: {
      operation: "snapshot_admit_put", expectedSession: created.session!, expiresAt, drainUntil,
    } })).applied).toBe(true);
    expect((await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: {
      operation: "snapshot_delete", ...runtime, snapshotId: session.snapshotId,
    } })).applied).toBe(true);
    await observer.hostedMember.delete({ where: { id: userId } });
    expect(await observer.hostedRuntimePutDrain.count({ where: { userId } })).toBe(1);
    expect(await observer.hostedRuntimeOrphan.count({ where: { userId } })).toBe(1);
    expect((await observer.hostedRuntimePutDrain.findFirstOrThrow({ where: { userId } })).drainUntil?.toISOString()).toBe(drainUntil);
  });

  it("serializes managed snapshot admission, binds immutable bytes and excludes direct PUT capabilities", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const created = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { operation: "snapshot_create", session: await snapshotSession(runtime) } });
    const command = { operation: "snapshot_managed_admit" as const, expectedSession: created.session!, uploadId: "synthetic-upload-a", encryptedByteSize: 4, encryptedSha256: "a".repeat(64) };
    const [a, b] = await Promise.all([
      executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command }),
      executeHostedRuntimeSnapshotCommand({ prisma: second, userId, command: { ...command, uploadId: "synthetic-upload-b" } }),
    ]);
    expect(a.applied && b.applied).toBe(true);
    expect(a.managedUpload).toEqual(b.managedUpload);
    expect(await observer.hostedRuntimePutDrain.count({ where: { userId } })).toBe(1);
    expect(a.managedUpload).toMatchObject({ encryptedByteSize: 4, encryptedSha256: "a".repeat(64), completedAt: null, verifiedAt: null });
    expect((await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { ...command, encryptedSha256: "b".repeat(64) } })).applied).toBe(false);
    expect((await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: {
      operation: "snapshot_admit_put", expectedSession: created.session!, expiresAt: new Date(Date.now() + 60_000).toISOString(), drainUntil: new Date(Date.now() + 120_000).toISOString(),
    } })).applied).toBe(false);
    const wrong = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: {
      operation: "snapshot_managed_settled", ...runtime, snapshotId: created.session!.snapshotId, uploadId: "wrong-upload", verified: true,
    } });
    expect(wrong.applied).toBe(false);
    expect((await observer.hostedRuntimePutDrain.findFirstOrThrow({ where: { userId } })).completedAt).toBeNull();
  });

  it("persists a declared MD5 with the managed receipt and keeps replays consistent with it", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const created = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { operation: "snapshot_create", session: await snapshotSession(runtime) } });
    const command = { operation: "snapshot_managed_admit" as const, expectedSession: created.session!, uploadId: "synthetic-upload-md5", encryptedByteSize: 4, encryptedSha256: "a".repeat(64), encryptedMd5: "c".repeat(32) };
    const admitted = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command });
    expect(admitted.applied).toBe(true);
    expect(admitted.managedUpload).toMatchObject({ encryptedMd5: "c".repeat(32) });
    expect((await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command })).managedUpload).toEqual(admitted.managedUpload);
    expect((await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { ...command, encryptedMd5: undefined } })).applied).toBe(true);
    expect((await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { ...command, encryptedMd5: "d".repeat(32) } })).applied).toBe(false);
    const read = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { operation: "snapshot_managed_read", ...runtime, snapshotId: created.session!.snapshotId } });
    expect(read.managedUpload?.encryptedMd5).toBe("c".repeat(32));
  });

  it("retains managed snapshot obligations after session deletion until exact abort or verified completion", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const created = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { operation: "snapshot_create", session: await snapshotSession(runtime) } });
    const admission = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: {
      operation: "snapshot_managed_admit", expectedSession: created.session!, uploadId: "synthetic-managed-upload", encryptedByteSize: 4, encryptedSha256: "a".repeat(64),
    } });
    expect(admission.applied).toBe(true);
    await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { operation: "snapshot_delete", ...runtime, snapshotId: created.session!.snapshotId } });
    await retireHostedRuntime({ prisma: first, identity: runtime });
    await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: runtime, runnerContainerName: null });
    await observer.hostedMember.delete({ where: { id: userId } });
    expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(false);
    const settled = { operation: "snapshot_managed_settled" as const, ...runtime, snapshotId: created.session!.snapshotId, uploadId: "synthetic-managed-upload", verified: true };
    const completed = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: settled });
    expect(completed.managedUpload?.verifiedAt).not.toBeNull();
    expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(true);
    const lateAbort = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { ...settled, verified: false } });
    expect(lateAbort.managedUpload).toEqual(completed.managedUpload);
  });

  it("cannot turn an issued direct snapshot capability into a revocable managed upload", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const created = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { operation: "snapshot_create", session: await snapshotSession(runtime) } });
    const direct = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: {
      operation: "snapshot_admit_put", expectedSession: created.session!, expiresAt: new Date(Date.now() + 60_000).toISOString(), drainUntil: new Date(Date.now() + 120_000).toISOString(),
    } });
    expect((await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: {
      operation: "snapshot_managed_admit", expectedSession: direct.session!, uploadId: "synthetic-managed-upload", encryptedByteSize: 4, encryptedSha256: "a".repeat(64),
    } })).applied).toBe(false);
    expect((await observer.hostedRuntimePutDrain.findFirstOrThrow({ where: { userId } })).uploadId).toBeNull();
  });

  it("serializes revocation ahead of final PUT admission on independent connections", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const created = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, command: { operation: "snapshot_create", session: await snapshotSession(runtime) } });
    const locked = deferred();
    const release = deferred();
    const [firstPid, secondPid] = await Promise.all([backendPid(first), backendPid(second)]);
    const blocker = blockerClient.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT user_id FROM hosted_runtime_owner WHERE user_id = ${userId} FOR UPDATE`;
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const revocation = retireHostedRuntime({ prisma: first, identity: runtime });
    await waitBlocked(observer, firstPid);
    const admission = executeHostedRuntimeSnapshotCommand({ prisma: second, userId, command: {
      operation: "snapshot_admit_put", expectedSession: created.session!,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), drainUntil: new Date(Date.now() + 120_000).toISOString(),
    } });
    const settled = Promise.allSettled([blocker, revocation, admission]);
    try { await waitBlocked(observer, secondPid); }
    finally { release.resolve(); await settled; }
    expect(await revocation).toBe(true);
    await expect(admission).rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
    expect(await observer.hostedRuntimePutDrain.count({ where: { userId } })).toBe(0);
    await expect(executeHostedRuntimeSnapshotCommand({ prisma: second, userId, command: {
      operation: "snapshot_heartbeat", ...runtime, snapshotId: created.session!.snapshotId,
    } })).rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
  });

  it("does not infer retirement from an old start timestamp", async () => {
    const userId = await member();
    const original = await claimHostedRuntime({
      prisma: first, userId, processingMode: "default", now: new Date("2020-01-01T00:00:00Z"),
    });
    expect(original.status).toBe("claimed");
    expect((await claim(userId, second)).status).toBe("existing");
  });

  it("keeps publication and revocation ordered under a row lock", async () => {
    const userId = await member();
    const owner = identity((await claim(userId)).owner);
    const secondPid = await backendPid(second);
    await observer.hostedWorkspace.create({ data: { userId } });
    const locked = deferred();
    const release = deferred();
    const publication = first.$transaction(async (tx) => {
      await requireHostedRuntimeOwnerTx(tx, owner);
      locked.resolve();
      await release.promise;
      await tx.hostedWorkspace.update({ where: { userId }, data: { version: { increment: 1 } } });
    });
    await locked.promise;
    const revocation = retireHostedRuntime({ prisma: second, identity: owner });
    const settled = Promise.allSettled([publication, revocation]);
    try {
      await waitBlocked(observer, secondPid);
    } finally {
      release.resolve();
      await settled;
    }
    await publication;
    expect(await revocation).toBe(true);
    expect((await observer.hostedWorkspace.findUniqueOrThrow({ where: { userId } })).version).toBe(1n);
    await expect(first.$transaction(async (tx) => {
      await requireHostedRuntimeOwnerTx(tx, owner);
      await tx.hostedWorkspace.update({ where: { userId }, data: { version: { increment: 1 } } });
    })).rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
  });

  it("rolls back a fenced publication and releases its locks", async () => {
    const userId = await member();
    const owner = identity((await claim(userId)).owner);
    await observer.hostedWorkspace.create({ data: { userId } });
    await expect(first.$transaction(async (tx) => {
      await requireHostedRuntimeOwnerTx(tx, owner);
      await tx.hostedWorkspace.update({ where: { userId }, data: { version: 1n } });
      throw new Error("synthetic rollback");
    })).rejects.toThrow("synthetic rollback");
    expect((await observer.hostedWorkspace.findUniqueOrThrow({ where: { userId } })).version).toBe(0n);
    expect(await retireHostedRuntime({ prisma: second, identity: owner })).toBe(true);
  });

  it.each(["checkpoint", "revocation"])("orders the composed checkpoint when %s obtains its lock first", async (firstOperation) => {
    const userId = await member();
    const owner = identity((await claim(userId)).owner);
    await observer.hostedWorkspace.create({ data: { userId } });
    const [checkpointPid, revokePid] = await Promise.all([backendPid(first), backendPid(second)]);
    const locked = deferred();
    const release = deferred();
    const blocker = blockerClient.$transaction(async (tx) => {
      if (firstOperation === "checkpoint") {
        await tx.$queryRaw`SELECT user_id FROM hosted_workspace WHERE user_id = ${userId} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT user_id FROM hosted_runtime_owner WHERE user_id = ${userId} FOR UPDATE`;
      }
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const checkpoint = () => checkpointHostedRuntimeWorkspace({
      prisma: first, userId, runtimeAuthority: { ...owner, workspaceVersion: "0" },
      expectedVersion: "0", reason: "canonical_runtime_commit",
      snapshotRef: { hash: "synthetic_checkpoint_hash", key: "bundles/vault/runtime-proof.bundle.json", size: 128, updatedAt: "2026-09-15T00:00:00Z" },
    });
    const revoke = () => retireHostedRuntime({ prisma: second, identity: owner });
    const firstResult = firstOperation === "checkpoint" ? checkpoint() : revoke();
    const firstSettled = Promise.allSettled([firstResult, blocker]);
    let nextResult: ReturnType<typeof checkpoint> | ReturnType<typeof revoke> | undefined;
    let nextSettled: Promise<unknown> | undefined;
    try {
      await waitBlocked(observer, firstOperation === "checkpoint" ? checkpointPid : revokePid);
      nextResult = firstOperation === "checkpoint" ? revoke() : checkpoint();
      nextSettled = Promise.allSettled([nextResult]);
      await waitBlocked(observer, firstOperation === "checkpoint" ? revokePid : checkpointPid);
    } finally {
      release.resolve();
      await Promise.all([firstSettled, nextSettled]);
    }
    const results = await Promise.allSettled([blocker, firstResult, nextResult]);
    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("fulfilled");
    expect(results[2].status).toBe(firstOperation === "checkpoint" ? "fulfilled" : "rejected");
    expect((await observer.hostedWorkspace.findUniqueOrThrow({ where: { userId } })).version)
      .toBe(firstOperation === "checkpoint" ? 1n : 0n);
  });

  it.each(["default", "system_mailbox", "inbox_media_retention"] as const)("preserves %s admission policy with a bounded game fallback", async processingMode => {
    for (const policy of ["missing", "active", "paused", "not_started", "suspended", "granted", "revoked"] as const) {
      const userId = await member(policy === "paused" || policy === "not_started" ? policy : "active");
      if (policy === "missing") await observer.hostedMember.delete({ where: { id: userId } });
      if (policy === "suspended") await observer.hostedMember.update({ where: { id: userId }, data: { suspendedAt: new Date() } });
      if (policy === "granted" || policy === "revoked") await observer.hostedConsentGrant.create({ data: {
        memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE, status: policy,
        documentVersionsJson: {}, source: "runtime_owner_proof", grantedAt: new Date(),
      } });
      const allowed = policy === "active" || policy === "granted" || policy === "paused" || (policy === "not_started" && processingMode === "inbox_media_retention");
      const operations: PrismaOperationTiming[] = [];
      const result = await runWithPrismaOperationTimings(operations, () => executeHostedRuntimeOwnerCommand({
        prisma: first, userId, command: { operation: "claim", processingMode },
      }));
      expect(result, policy).toMatchObject({ cutover: "postgres", status: allowed ? "claimed" : "blocked" });
      expect(operations, policy).toHaveLength(allowed ? 4 : processingMode === "inbox_media_retention" ? 2 : 3);
      if (!allowed) {
        // The Worker spaces only admission denials; the reason never names the policy.
        expect(result, policy).toEqual({ cutover: "postgres", status: "blocked", owner: null, blockedReason: "admission" });
        expect(await observer.hostedRuntimeOwner.findUnique({ where: { userId } })).toBeNull();
      }
    }
  });

  it.each(["family", "owner", "participant"] as const)("preserves %s sponsorship while checking the admitted member's consent", async sponsorship => {
    const userId = await member("paused");
    const sponsorId = await member();
    const groupId = `runtime_family_${randomUUID()}`;
    try {
      if (sponsorship === "family") {
        await observer.hostedAccountGroup.create({ data: { id: groupId, ownerMemberId: sponsorId, billingStatus: "active" } });
        await observer.hostedAccountGroupMembership.create({ data: {
          id: `runtime_membership_${randomUUID()}`, groupId, memberId: userId, role: "member",
        } });
      } else {
        await observer.hostedThreadContainer.create({ data: {
          memberId: userId, ownerMemberId: sponsorship === "owner" ? sponsorId : await member("paused"),
        } });
        if (sponsorship === "participant") await observer.hostedThreadContainerParticipant.create({ data: {
          containerMemberId: userId, participantMemberId: sponsorId,
          handleLookupKey: `synthetic_handle_${randomUUID()}`, firstSeenAt: new Date(), lastSeenAt: new Date(),
        } });
      }
      expect(await claim(userId)).toMatchObject({ status: "claimed" });
      await observer.hostedConsentGrant.create({ data: {
        memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE, status: "granted",
        documentVersionsJson: {}, source: "runtime_owner_proof", grantedAt: new Date(),
      } });
      await revokeHostedConsentScope({ prisma: observer, memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE });
      for (const processingMode of ["default", "inbox_media_retention"] as const) {
        expect(await claimHostedRuntime({ prisma: first, userId, processingMode }))
          .toMatchObject({ status: "blocked", reason: "admission" });
      }
    } finally {
      await observer.hostedThreadContainer.deleteMany({ where: { memberId: userId } });
      await observer.hostedAccountGroup.deleteMany({ where: { id: groupId } });
    }
  });

  it("checks consent at admission while an admitted owner can finish", async () => {
    const userId = await member();
    await observer.hostedConsentGrant.create({ data: {
      memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE, status: "granted",
      documentVersionsJson: {}, source: "runtime_owner_proof", grantedAt: new Date(),
    } });
    const owner = identity((await claim(userId)).owner);
    await revokeHostedConsentScope({
      prisma: second, memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE,
    });
    await expect(first.$transaction((tx) => requireHostedRuntimeOwnerTx(tx, owner)))
      .resolves.toMatchObject({ attemptId: owner.attemptId });
    expect(await claimHostedRuntime({ prisma: first, userId, processingMode: "default" }))
      .toEqual({ cutover: "postgres", status: "blocked", reason: "admission" });
  });

  it.each(["consent", "suspension", "billing"] as const)("keeps admitted provider work usable after %s changes and rechecks product policy for the next run", async policy => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const tokenHash = "c".repeat(64);
    const runnerContainerName = "synthetic-admitted-slot";
    await prepareHostedRuntimeLaunch({ prisma: first, identity: runtime, runnerContainerName,
      workspaceVersion: "0", platformAiUsageAllowed: true, providerEgressTokenHash: tokenHash });
    if (policy === "consent") {
      await observer.hostedConsentGrant.create({ data: {
        memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE, status: "granted",
        documentVersionsJson: {}, source: "runtime_owner_proof", grantedAt: new Date(),
      } });
      await revokeHostedConsentScope({ prisma: observer, memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE });
    } else {
      await observer.hostedMember.update({ where: { id: userId }, data: policy === "suspension"
        ? { suspendedAt: new Date() } : { billingStatus: "paused" } });
    }
    const tokenCommand = { operation: "authorize_provider" as const, runnerContainerName: null,
      providerEgressTokenHash: tokenHash, providerKind: "linq" };
    expect(await executeHostedRuntimeOwnerCommand({ prisma: second, userId, command: tokenCommand }))
      .toMatchObject({ cutover: "postgres", status: "authorized", owner: { attemptId: runtime.attemptId } });
    expect(await executeHostedRuntimeOwnerCommand({ prisma: second, userId,
      command: { operation: "authorize_effect", ...runtime, runnerContainerName, managedAi: false } }))
      .toMatchObject({ status: "authorized", owner: { attemptId: runtime.attemptId } });
    await retireHostedRuntime({ prisma: first, identity: runtime });
    expect(await executeHostedRuntimeOwnerCommand({ prisma: second, userId, command: tokenCommand }))
      .toMatchObject({ status: "blocked", owner: null });
    await expect(first.$transaction(tx => requireHostedRuntimeOwnerTx(tx, runtime)))
      .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
    await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: runtime, runnerContainerName });
    const next = await claimHostedRuntime({ prisma: first, userId, processingMode: "default" });
    if (policy === "billing") {
      expect(next).toMatchObject({ cutover: "postgres", status: "claimed" });
      expect(await readHostedAiUsageGate({ memberId: userId, prisma: observer })).toMatchObject({ allowed: false });
    } else {
      expect(next).toEqual({ cutover: "postgres", status: "blocked", reason: "admission" });
    }
  });

  it.each(["default", "inbox_media_retention"] as const)("serializes consent withdrawal with a waiting %s claim", async processingMode => {
    const userId = await member();
    await observer.hostedConsentGrant.create({ data: {
      memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE, status: "granted",
      documentVersionsJson: {}, source: "runtime_owner_proof", grantedAt: new Date(),
    } });
    const [revokerPid, claimantPid] = await Promise.all([backendPid(first), backendPid(second)]);
    const locked = deferred();
    const release = deferred();
    const blocker = blockerClient.$transaction(async (tx) => {
      await lockHostedMemberRow(tx, userId);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const revocation = revokeHostedConsentScope({ prisma: first, memberId: userId, scope: HOSTED_HEALTH_DATA_CONSENT_SCOPE });
    const revocationSettled = Promise.allSettled([revocation, blocker]);
    let claiming: ReturnType<typeof claimHostedRuntime> | undefined;
    let claimSettled: Promise<unknown> | undefined;
    try {
      await waitBlocked(observer, revokerPid);
      claiming = claimHostedRuntime({ prisma: second, userId, processingMode });
      claimSettled = Promise.allSettled([claiming]);
      await waitBlocked(observer, claimantPid);
    } finally {
      release.resolve();
      await Promise.all([revocationSettled, claimSettled]);
    }
    await Promise.all([blocker, revocation]);
    expect(await claiming).toEqual({ cutover: "postgres", status: "blocked", reason: "admission" });
  });

  it("never restores revoked AI permission on a lost launch-ack retry", async () => {
    const userId = await member();
    const owner = identity((await claim(userId)).owner);
    const launch = {
      prisma: first, identity: owner, runnerContainerName: "synthetic-retry-slot",
      workspaceVersion: "0",
      platformAiUsageAllowed: true, providerEgressTokenHash: null,
    };
    await prepareHostedRuntimeLaunch(launch);
    await second.$transaction((tx) => revokeHostedRuntimeAiUsageTx(tx, owner));
    expect((await prepareHostedRuntimeLaunch(launch)).platformAiUsageAllowed).toBe(false);
    await expect(prepareHostedRuntimeLaunch({ ...launch, runnerContainerName: "synthetic-wrong-slot" }))
      .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
  });

  it("preserves cleanup targets after canonical account deletion", async () => {
    const userId = await member();
    const owner = identity((await claim(userId)).owner);
    await prepareHostedRuntimeLaunch({
      prisma: first, identity: owner, runnerContainerName: "synthetic-deletion-slot",
      workspaceVersion: "0",
      platformAiUsageAllowed: false, providerEgressTokenHash: null,
    });
    await observer.hostedMember.delete({ where: { id: userId } });
    expect(await observer.hostedRuntimeOwner.findUnique({ where: { userId } }))
      .toMatchObject({ runnerContainerName: "synthetic-deletion-slot" });
    expect(await authorizeHostedRuntimeProvider({ prisma: first, userId,
      runnerContainerName: "synthetic-deletion-slot", providerEgressTokenHash: null, providerKind: "openai" })).toMatchObject({ owner: null });
    await expect(first.$transaction((tx) => requireHostedRuntimeOwnerTx(tx, owner)))
      .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
  });

  it("protects canonical snapshot payloads and rejects publication after cleanup retirement", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const ref = { hash: "synthetic_retained_bundle", key: "bundles/vault/retained-proof.bundle.json", size: 128, updatedAt: "2026-09-15T00:00:00Z" };
    const future = new Date(Date.now() + 2 * 3_600_000);
    await observer.hostedWorkspace.create({ data: { userId } });
    await first.$transaction(async tx => {
      await requireHostedRuntimeOwnerTx(tx, runtime);
      await recordRuntimeOrphansTx(tx, userId, snapshotOrphanCandidates(ref), new Date());
    });
    await checkpointHostedRuntimeWorkspace({ prisma: first, userId, runtimeAuthority: { ...runtime, workspaceVersion: "0" }, expectedVersion: "0", reason: "canonical_runtime_commit", snapshotRef: ref });
    expect((await claimHostedRuntimeResourceCleanup({ prisma: second, now: future })).orphans.filter(row => row.userId === userId)).toHaveLength(0);
    expect(await observer.hostedRuntimeOrphan.findFirstOrThrow({ where: { userId } })).toMatchObject({ retiredAt: null });
    await checkpointHostedRuntimeWorkspace({ prisma: first, userId, runtimeAuthority: { ...runtime, workspaceVersion: "1" }, expectedVersion: "1", reason: "canonical_runtime_commit", snapshotRef: null });
    const now = new Date(future.getTime() + 2 * 3_600_000);
    const retired = (await claimHostedRuntimeResourceCleanup({ prisma: second, now })).orphans.find(row => row.userId === userId);
    if (!retired) throw new Error("Expected an orphan cleanup receipt.");
    await expect(checkpointHostedRuntimeWorkspace({ prisma: first, userId, runtimeAuthority: { ...runtime, workspaceVersion: "2" }, expectedVersion: "2", reason: "canonical_runtime_commit", snapshotRef: ref }))
      .rejects.toMatchObject({ code: "HOSTED_RUNTIME_RESOURCE_RETIRED" });
    expect((await claimHostedRuntimeResourceCleanup({ prisma: second, now })).orphans.find(row => row.userId === userId)?.revision).toBe(retired.revision);
    expect(await acknowledgeHostedRuntimeOrphanPurge({ prisma: first, orphan: retired, now })).toBe(true);
    expect((await claimHostedRuntimeResourceCleanup({ prisma: second, now })).orphans.some(row => row.userId === userId)).toBe(false);
  });

  it.each([
    { legacyHeartbeat: false, upload: "pending" },
    { legacyHeartbeat: true, upload: "pending" },
    { legacyHeartbeat: false, upload: "settled" },
    { legacyHeartbeat: true, upload: "settled" },
    { legacyHeartbeat: false, upload: "published" },
    { legacyHeartbeat: true, upload: "published" },
  ] as const)("protects snapshots through exact writes and canonical refs, not heartbeat state: %j", async ({ legacyHeartbeat, upload }) => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const now = new Date();
    const admittedAt = new Date(now.getTime() - 2 * 3_600_000);
    const session = { ...await snapshotSession(runtime), createdAt: admittedAt.toISOString(),
      expiresAt: new Date(admittedAt.getTime() + 3_600_000).toISOString() };
    await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, now: admittedAt,
      command: { operation: "snapshot_create", session } });
    const admitted = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, now: admittedAt,
      command: { operation: "snapshot_managed_admit", expectedSession: session,
        uploadId: "synthetic-cleanup-upload", encryptedByteSize: 128, encryptedSha256: "a".repeat(64) } });
    const read = await executeHostedRuntimeSnapshotCommand({ prisma: first, userId,
      command: { operation: "snapshot_managed_read", ...runtime, snapshotId: session.snapshotId } });
    expect(read.session?.snapshotId).toBe(session.snapshotId);
    expect(read.managedUpload).toEqual(admitted.managedUpload);
    if (legacyHeartbeat) {
      expect((await executeHostedRuntimeSnapshotCommand({ prisma: first, userId, now,
        command: { operation: "snapshot_heartbeat", ...runtime, snapshotId: session.snapshotId } })).applied).toBe(true);
    }
    if (upload !== "pending") {
      await executeHostedRuntimeSnapshotCommand({ prisma: first, userId,
        command: { operation: "snapshot_managed_settled", ...runtime, snapshotId: session.snapshotId,
          uploadId: "synthetic-cleanup-upload", verified: true } });
    }
    const ref = {
      schema: HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA, userId, snapshotId: session.snapshotId,
      objectKey: session.objectKey, createdAt: session.createdAt,
      encryption: { ...session.encryption, ivBase64: Buffer.alloc(12).toString("base64url") },
      upload: "direct-r2-presigned-put" as const,
      archive: { compression: "zstd" as const, format: "tar" as const,
        encryptedByteSize: 128, encryptedObjectSha256: "a".repeat(64),
        plaintextArchiveSha256: "b".repeat(64), fileCount: 1, totalPlainBytes: 256 },
    };
    await observer.hostedWorkspace.create({ data: { userId } });
    if (upload === "published") {
      await checkpointHostedRuntimeWorkspace({ prisma: first, userId,
        runtimeAuthority: { ...runtime, workspaceVersion: "0" }, expectedVersion: "0",
        reason: "idle_shutdown", snapshotRef: ref });
      // A current archive stays protected even when its cleanup grace has passed.
      await observer.hostedRuntimeOrphan.updateMany({ where: { userId }, data: { cleanupAt: now } });
    }
    const claimed = (await claimHostedRuntimeResourceCleanup({ prisma: second, now })).orphans
      .filter(row => row.userId === userId);
    expect(claimed).toHaveLength(upload === "settled" ? 1 : 0);
    if (upload === "settled") {
      await expect(checkpointHostedRuntimeWorkspace({ prisma: first, userId,
        runtimeAuthority: { ...runtime, workspaceVersion: "0" }, expectedVersion: "0",
        reason: "idle_shutdown", snapshotRef: ref }))
        .rejects.toMatchObject({ code: "HOSTED_RUNTIME_RESOURCE_RETIRED" });
      expect((await observer.hostedRuntimePutDrain.findFirstOrThrow({ where: { userId } })).completedAt).not.toBeNull();
    }
  });

  it.each(["none", "soon", "unknown"] as const)("retains a replaced v2 snapshot without extending %s content expiry", async (expiry) => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const session = await snapshotSession(runtime);
    const ref = {
      schema: HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA,
      userId, snapshotId: session.snapshotId, objectKey: session.objectKey,
      createdAt: session.createdAt, encryption: { ...session.encryption, ivBase64: Buffer.alloc(12).toString("base64url") },
      upload: "direct-r2-presigned-put" as const,
      archive: { compression: "zstd" as const, format: "tar" as const,
        encryptedByteSize: 128, encryptedObjectSha256: "a".repeat(64),
        plaintextArchiveSha256: "b".repeat(64), fileCount: 5, totalPlainBytes: 256 },
    };
    const contentExpiry = new Date(Date.now() + 30 * 60_000);
    await observer.hostedWorkspace.create({ data: { userId } });
    await checkpointHostedRuntimeWorkspace({ prisma: first, userId, runtimeAuthority: { ...runtime, workspaceVersion: "0" }, expectedVersion: "0", reason: "idle_shutdown", snapshotRef: ref,
      ...(expiry === "unknown" ? {} : { inboxMediaRetentionWakeAt: expiry === "none" ? null : contentExpiry }),
    });
    const retained = await observer.hostedRuntimeOrphan.findFirstOrThrow({ where: { userId, kind: "snapshot" } });
    expect(retained.snapshotRef).toEqual(ref);
    if (expiry === "none") expect(retained.cleanupAt.getTime()).toBe(Date.parse(ref.createdAt) + HOSTED_RUNTIME_SNAPSHOT_RECOVERY_RETENTION_MS);
    if (expiry === "soon") expect(retained.cleanupAt).toEqual(contentExpiry);
    if (expiry === "unknown") expect(retained.cleanupAt.getTime() - retained.createdAt.getTime()).toBe(65 * 60_000);
    const unchangedOperations: PrismaOperationTiming[] = [];
    await runWithPrismaOperationTimings(unchangedOperations, () => checkpointHostedRuntimeWorkspace({
      prisma: first, userId, runtimeAuthority: { ...runtime, workspaceVersion: "1" },
      expectedVersion: "1", reason: "canonical_runtime_commit", snapshotRef: ref,
      nextWakeAt: contentExpiry, nextWakeReason: "synthetic-status-progress",
    }));
    expect(await observer.hostedRuntimeOrphan.findFirstOrThrow({ where: { userId, kind: "snapshot" } })).toEqual(retained);
    expect((await observer.hostedWorkspace.findUniqueOrThrow({ where: { userId } })).version).toBe(2n);
    expect(unchangedOperations.some(operation => operation.key === "HostedRuntimeOrphan.upsert"
      || operation.key === "HostedRuntimeOrphan.findUnique")).toBe(false);
    // A current snapshot stays protected, but moving its cleanup retry must
    // not extend the archive's fixed recovery deadline when it is replaced.
    expect((await claimHostedRuntimeResourceCleanup({ prisma: second, now: retained.cleanupAt })).orphans.some(row => row.userId === userId)).toBe(false);
    const deferred = await observer.hostedRuntimeOrphan.findFirstOrThrow({ where: { userId, kind: "snapshot" } });
    expect(deferred.cleanupAt.getTime()).toBeGreaterThan(retained.cleanupAt.getTime());
    expect(deferred.recoveryUntil).toEqual(retained.cleanupAt);
    await checkpointHostedRuntimeWorkspace({ prisma: first, userId, runtimeAuthority: { ...runtime, workspaceVersion: "2" }, expectedVersion: "2", reason: "canonical_runtime_commit", snapshotRef: null });
    const lateAt = new Date();
    await first.$transaction(async tx => {
      await requireHostedRuntimeOwnerTx(tx, runtime);
      await recordRuntimeOrphansTx(tx, userId, [{ kind: "snapshot", resourceId: ref.snapshotId,
        objectKey: ref.objectKey, snapshotRef: Prisma.DbNull }], lateAt);
    });
    const afterLateRecord = await observer.hostedRuntimeOrphan.findFirstOrThrow({ where: { userId, kind: "snapshot" } });
    expect(afterLateRecord.snapshotRef).toEqual(ref);
    expect(afterLateRecord.cleanupAt).toEqual(retained.cleanupAt);
    expect((await claimHostedRuntimeResourceCleanup({ prisma: second, now: new Date(afterLateRecord.cleanupAt.getTime() - 1) })).orphans.some(row => row.userId === userId)).toBe(false);
    const retired = (await claimHostedRuntimeResourceCleanup({ prisma: second, now: afterLateRecord.cleanupAt })).orphans.find(row => row.userId === userId);
    expect(retired).toBeDefined();
    expect(retired?.snapshotRef).toEqual(ref);
    expect(retired?.retiredAt).not.toBeNull();
  });

  it("admits media reads with current ownership and rejects stale reads before expiration changes", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const descriptor = { mediaId: "c".repeat(64), mediaKind: "image" as const,
      byteSize: 12, sha256: "d".repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const run = (command: Parameters<typeof executeHostedRuntimeMediaCommand>[0]["command"], now?: Date) =>
      executeHostedRuntimeMediaCommand({ prisma: first, userId, command, now });
    expect(await run({ operation: "admit_read", ...runtime, descriptor }))
      .toMatchObject({ applied: true, reason: "unregistered" });
    await run({ operation: "register", ...runtime, descriptor });
    expect(await run({ operation: "admit_read", ...runtime, descriptor }))
      .toMatchObject({ applied: true, reason: "active" });
    // Old Worker versions still authorize independently before their legacy read.
    expect(await run({ operation: "read", descriptor })).toMatchObject({ applied: true, reason: "active" });
    expect(await run({ operation: "admit_read", ...runtime, descriptor: { ...descriptor, byteSize: 13 } }))
      .toMatchObject({ applied: false, reason: "descriptor_mismatch" });
    const expiredAt = new Date(Date.parse(descriptor.expiresAt) + 1);
    await expect(run({ operation: "admit_read", ...runtime, generation: String(BigInt(runtime.generation) + 1n), descriptor }, expiredAt))
      .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
    expect(await observer.hostedRuntimeMedia.findUniqueOrThrow({ where: { userId_mediaId: { userId, mediaId: descriptor.mediaId } } }))
      .toMatchObject({ retiredAt: null });
    expect(await run({ operation: "admit_read", ...runtime, descriptor }, expiredAt))
      .toMatchObject({ applied: false, reason: "expired" });
    await retireHostedRuntime({ prisma: first, identity: runtime });
    await expect(run({ operation: "admit_read", ...runtime, descriptor }))
      .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
  });

  it.each([14, 30, 90])("registers successful media with its %i-day retention instead of the orphan deadline", async days => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + days * 86_400_000).toISOString();
    const descriptor = { mediaId: "a".repeat(64), mediaKind: days === 30 ? "video" as const : "image" as const,
      byteSize: 12, sha256: "b".repeat(64), expiresAt };
    const run = (command: Parameters<typeof executeHostedRuntimeMediaCommand>[0]["command"], at = now) =>
      executeHostedRuntimeMediaCommand({ prisma: first, userId, command, now: at });
    await run({ operation: "admit_put", ...runtime, descriptor, writeId: "retention-write", uploadId: "retention-upload" });
    await run({ operation: "release_put", mediaId: descriptor.mediaId, writeId: "retention-write" });
    await run({ operation: "register", ...runtime, descriptor });
    const afterGrace = new Date(now.getTime() + 66 * 60_000);
    expect((await claimHostedRuntimeResourceCleanup({ prisma: second, now: afterGrace })).media
      .filter(row => row.userId === userId)).toHaveLength(0);
    expect(await run({ operation: "read", descriptor }, afterGrace)).toMatchObject({ applied: true, reason: "active" });
    // A subsequent registration still cannot extend an established finite expiry.
    await run({ operation: "register", ...runtime, descriptor: { ...descriptor,
      expiresAt: new Date(now.getTime() + (days + 1) * 86_400_000).toISOString() } });
    expect(await observer.hostedRuntimeMedia.findUniqueOrThrow({ where: { userId_mediaId: { userId, mediaId: descriptor.mediaId } } }))
      .toMatchObject({ expiresAt: new Date(expiresAt), retiredAt: null });
    expect(await run({ operation: "read", descriptor }, new Date(expiresAt))).toMatchObject({ applied: false, reason: "expired" });
  });

  it("cleans up completed uploads that never register after the orphan grace", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const now = new Date();
    const descriptor = { mediaId: "a".repeat(64), mediaKind: "image" as const, byteSize: 12,
      sha256: "b".repeat(64), expiresAt: new Date(now.getTime() + 90 * 86_400_000).toISOString() };
    await executeHostedRuntimeMediaCommand({ prisma: first, userId, now,
      command: { operation: "admit_put", ...runtime, descriptor, writeId: "abandoned-write", uploadId: "abandoned-upload" } });
    await executeHostedRuntimeMediaCommand({ prisma: first, userId, now,
      command: { operation: "release_put", mediaId: descriptor.mediaId, writeId: "abandoned-write" } });
    expect((await claimHostedRuntimeResourceCleanup({ prisma: second, now: new Date(now.getTime() + 66 * 60_000) })).media
      .filter(row => row.userId === userId)).toHaveLength(1);
    expect(await executeHostedRuntimeMediaCommand({ prisma: first, userId,
      command: { operation: "register", ...runtime, descriptor } })).toMatchObject({ applied: false, reason: "expired" });
  });

  it.each(["retire", "sweep", "late_null"] as const)("terminalizes never-uploaded pending media through finite registration: %s", async finish => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const now = new Date();
    const descriptor = { mediaId: "a".repeat(64), mediaKind: "image" as const,
      byteSize: 12, sha256: "b".repeat(64), expiresAt: new Date(0).toISOString() };
    const run = (command: Parameters<typeof executeHostedRuntimeMediaCommand>[0]["command"]) =>
      executeHostedRuntimeMediaCommand({ prisma: first, userId, command, now });
    expect(await run({ operation: "retire", ...runtime, mediaId: descriptor.mediaId })).toMatchObject({ applied: false });
    expect(await run({ operation: "register", ...runtime, descriptor })).toMatchObject({ applied: true });
    if (finish === "late_null") {
      // Finite registration alone is not terminal; a prior null request can land.
      expect(await run({ operation: "register", ...runtime, descriptor: { ...descriptor, expiresAt: null } })).toMatchObject({ applied: true });
      expect(await observer.hostedRuntimeMedia.findUniqueOrThrow({ where: { userId_mediaId: { userId, mediaId: descriptor.mediaId } } })).toMatchObject({ expiresAt: null, retiredAt: null });
    }
    if (finish === "sweep") {
      expect((await claimHostedRuntimeResourceCleanup({ prisma: second, now })).media.filter(row => row.userId === userId)).toHaveLength(1);
    } else expect(await run({ operation: "retire", ...runtime, mediaId: descriptor.mediaId })).toMatchObject({ applied: true });
    expect(await run({ operation: "register", ...runtime, descriptor: { ...descriptor, expiresAt: null } })).toMatchObject({ applied: false, reason: "expired" });
    expect(await run({ operation: "admit_put", ...runtime, descriptor, writeId: "late-put", uploadId: "late-upload" })).toMatchObject({ applied: false, reason: "expired" });
    expect(await run({ operation: "retire", ...runtime, mediaId: descriptor.mediaId })).toMatchObject({ applied: true });
    expect(await observer.hostedRuntimeMedia.count({ where: { userId, retiredAt: null, expiresAt: null } })).toBe(0);
  });

  it("keeps media retirement terminal and fences purge acknowledgements after a late upload", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const descriptor = { mediaId: "a".repeat(64), mediaKind: "image" as const, byteSize: 12, sha256: "b".repeat(64), expiresAt: null };
    const run = (command: Parameters<typeof executeHostedRuntimeMediaCommand>[0]["command"]) =>
      executeHostedRuntimeMediaCommand({ prisma: first, userId, command });
    expect(await run({ operation: "read", descriptor })).toMatchObject({ applied: true, reason: "unregistered" });
    await run({ operation: "register", ...runtime, descriptor });
    const retired = await run({ operation: "retire", ...runtime, mediaId: descriptor.mediaId });
    if (!retired.purge) throw new Error("Expected a durable purge receipt.");
    expect(await run({ operation: "acknowledge_purge", purge: retired.purge })).toMatchObject({ applied: true });
    const lateUpload = await run({ operation: "register", ...runtime, descriptor });
    expect(lateUpload).toMatchObject({ applied: false, reason: "expired" });
    if (!lateUpload.purge) throw new Error("Expected a rearmed purge receipt.");
    expect(lateUpload.purge.revision).not.toBe(retired.purge.revision);
    expect(await run({ operation: "acknowledge_purge", purge: retired.purge })).toMatchObject({ applied: false });
    expect(await run({ operation: "read", descriptor })).toMatchObject({ applied: false, reason: "expired" });
    await observer.hostedMember.delete({ where: { id: userId } });
    expect(await observer.hostedRuntimeMedia.findUnique({ where: { userId_mediaId: { userId, mediaId: descriptor.mediaId } } }))
      .toMatchObject({ retiredAt: expect.any(Date), purgedAt: null });
    expect(await run({ operation: "acknowledge_purge", purge: lateUpload.purge })).toMatchObject({ applied: true });
  });

  it.each(["read", "admit_read"] as const)("serializes expired-media %s with a racing preservation registration", async operation => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const descriptor = { mediaId: "c".repeat(64), mediaKind: "video" as const, byteSize: 21, sha256: "d".repeat(64), expiresAt: "2026-01-01T00:00:00.000Z" };
    await executeHostedRuntimeMediaCommand({ prisma: observer, userId, command: { operation: "register", ...runtime, descriptor } });
    const [firstPid, secondPid] = await Promise.all([backendPid(first), backendPid(second)]);
    const locked = deferred();
    const release = deferred();
    const blocker = blockerClient.$transaction(async (tx) => {
      await lockHostedRuntimeMediaTx(tx, userId, descriptor.mediaId);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const retirement = executeHostedRuntimeMediaCommand({ prisma: first, userId, command: { operation, ...runtime, descriptor } });
    const settling = Promise.allSettled([retirement, blocker]);
    let registration: ReturnType<typeof executeHostedRuntimeMediaCommand> | undefined;
    let registered: Promise<unknown> | undefined;
    try {
      await waitBlocked(observer, firstPid);
      registration = executeHostedRuntimeMediaCommand({ prisma: second, userId, command: { operation: "register", ...runtime, descriptor: { ...descriptor, expiresAt: null } } });
      registered = Promise.allSettled([registration]);
      await waitBlocked(observer, secondPid);
    } finally {
      release.resolve();
      await Promise.all([settling, registered]);
    }
    expect(await retirement).toMatchObject({ applied: false, reason: "expired" });
    expect(await registration).toMatchObject({ applied: false, reason: "expired" });
  });

  it("admits account cleanup only after membership, exact target, and upload drains are gone", async () => {
    const userId = await member();
    expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(false);
    const runtime = identity((await claim(userId)).owner);
    await observer.hostedMember.delete({ where: { id: userId } });
    expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(false);
    await retireHostedRuntime({ prisma: first, identity: runtime });
    await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: runtime, runnerContainerName: null });
    await observer.hostedRuntimePutDrain.create({ data: { ...runtime, generation: BigInt(runtime.generation),
      writeId: "snapshot:synthetic-deletion", kind: "snapshot", admittedAt: new Date(), drainUntil: new Date(Date.now() + 60_000) } });
    expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(false);
    await observer.hostedRuntimePutDrain.updateMany({ where: { userId }, data: { completedAt: new Date() } });
    expect(await isHostedRuntimeDeletionReady({ prisma: first, userId })).toBe(true);
  });

  it("records media before PUT and retains uncertain writes across retirement and deletion", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const now = new Date();
    const descriptor = { mediaId: "e".repeat(64), mediaKind: "image" as const,
      byteSize: 30, sha256: "f".repeat(64), expiresAt: null };
    const command = { operation: "admit_put" as const, uploadId: "synthetic-upload", ...runtime, writeId: "synthetic-media-write", descriptor };
    expect(await executeHostedRuntimeMediaCommand({ prisma: first, userId, command, now })).toMatchObject({ applied: true });
    expect(await executeHostedRuntimeMediaCommand({ prisma: first, userId, command, now })).toMatchObject({ applied: false });
    expect(await executeHostedRuntimeMediaCommand({ prisma: second, userId, command: {
      operation: "retire", ...runtime, mediaId: descriptor.mediaId,
    }, now })).toMatchObject({ applied: true, purge: null });
    const sweepAt = new Date(now.getTime() + 2 * 60 * 60_000);
    expect((await claimHostedRuntimeResourceCleanup({ prisma: second, now: sweepAt })).media
      .filter(row => row.userId === userId)).toEqual([]);
    await observer.hostedMember.delete({ where: { id: userId } });
    expect(await executeHostedRuntimeMediaCommand({ prisma: second, userId, command: {
      operation: "release_put", writeId: command.writeId, mediaId: descriptor.mediaId,
    }, now: sweepAt })).toMatchObject({ applied: true });
    const nextSweepAt = new Date(sweepAt.getTime() + 60_000);
    const cleanup = await claimHostedRuntimeResourceCleanup({ prisma: second, now: nextSweepAt });
    expect(cleanup.media.filter(row => row.userId === userId)).toHaveLength(1);
    // A failed purge is paced using metadata, so it cannot dominate every sweep.
    expect((await claimHostedRuntimeResourceCleanup({ prisma: second, now: sweepAt })).media
      .filter(row => row.userId === userId)).toEqual([]);
  });

  it("records one failure per exact attempt without releasing it or touching its successor", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const failure = () => recordHostedRuntimeFailure({ prisma: first, identity: runtime, errorCode: "runtime_phase:mailbox.import.initial" });
    expect(await failure()).toBe(true);
    expect(await failure()).toBe(false);
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toMatchObject({
      phase: "starting", attemptId: runtime.attemptId, failureCount: 1,
      lastErrorCode: "runtime_phase:mailbox.import.initial",
    });
    await retireHostedRuntime({ prisma: first, identity: runtime });
    await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: runtime, runnerContainerName: null });
    const successor = (await claim(userId)).owner!;
    expect(await failure()).toBe(false);
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toMatchObject({
      attemptId: successor.attemptId, lastErrorCode: null, failureCount: 1,
    });
  });

  it("admits 36 replica receipts atomically and retains unknown uploads through deletion", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const objectKey = `${await hostedBrowserVaultReplicaUserPrefix({ userId })}synthetic-batch.json`;
    const keys = [objectKey, ...listHostedBrowserVaultReplicaSiblingObjectKeys(objectKey)];
    const uploads = keys.map((objectKey, index) => ({ objectKey, writeId: `batch-${index}`, uploadId: `upload-${index}` }));
    const command = { operation: "admit_batch" as const, ...runtime, objectKey, uploads };
    const operations: PrismaOperationTiming[] = [];
    expect(await runWithPrismaOperationTimings(operations, () => executeHostedRuntimeReplicaPutCommand({ prisma: first, userId, command }))).toEqual({ applied: true });
    expect(operations.map(operation => operation.key).filter(key => key.startsWith("HostedRuntimePutDrain.")))
      .toEqual(["HostedRuntimePutDrain.findFirst", "HostedRuntimePutDrain.createMany"]);
    // Bound includes every raw authority lock and orphan operation, independent
    // of the 36-upload cardinality; one short transaction owns all of them.
    expect(operations).toHaveLength(6);
    const rows = () => observer.hostedRuntimePutDrain.findMany({ where: { userId }, orderBy: { writeId: "asc" } });
    expect(await rows()).toHaveLength(36);
    expect((await rows()).every(row => row.uploadId && row.completedAt === null && row.drainUntil === null)).toBe(true);
    expect(await executeHostedRuntimeReplicaPutCommand({ prisma: second, userId, command })).toEqual({ applied: false });
    // A partially reused batch must not admit its otherwise-new identity.
    expect(await executeHostedRuntimeReplicaPutCommand({ prisma: second, userId,
      command: { ...command, uploads: [uploads[0]!, { ...uploads[1]!, writeId: "new-write" }] } })).toEqual({ applied: false });
    expect(await rows()).toHaveLength(36);
    const settled = uploads.slice(1).map(upload => upload.writeId);
    const release = () => executeHostedRuntimeReplicaPutCommand({ prisma: second, userId,
      command: { operation: "release_batch", writeIds: settled } });
    await retireHostedRuntime({ prisma: first, identity: runtime });
    await expect(executeHostedRuntimeReplicaPutCommand({ prisma: first, userId, command: { ...command,
      uploads: uploads.map(upload => ({ ...upload, writeId: `late-${upload.writeId}` })) } }))
      .rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
    await observer.hostedMember.delete({ where: { id: userId } });
    expect(await release()).toEqual({ applied: true });
    expect(await release()).toEqual({ applied: false });
    const pending = (await rows()).filter(row => row.completedAt === null);
    expect(pending).toMatchObject([{ writeId: "replica:batch-0", objectKey, uploadId: "upload-0", drainUntil: null }]);
    expect(await isHostedRuntimeDeletionReady({ prisma: observer, userId })).toBe(false);
    uploadRecovery.purge.mockResolvedValue(undefined);
    await reconcileHostedRuntimeUploads({ prisma: observer, now: new Date(Date.now() + 70 * 60_000), deadlineAtMs: Date.now() + 5_000 });
    expect(uploadRecovery.purge).toHaveBeenCalledWith(expect.objectContaining({ userId,
      resource: { kind: "multipart", objectKey, uploadId: "upload-0" } }));
    expect((await rows()).every(row => row.completedAt !== null)).toBe(true);
  });

  it("rejects foreign or retired replica families without partial batch admission", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const objectKey = `${await hostedBrowserVaultReplicaUserPrefix({ userId })}synthetic-retired.json`;
    const command = { operation: "admit_batch" as const, ...runtime, objectKey,
      uploads: [{ objectKey, writeId: "first", uploadId: "first-upload" },
        { objectKey: `${objectKey}/foreign`, writeId: "second", uploadId: "second-upload" }] };
    await expect(executeHostedRuntimeReplicaPutCommand({ prisma: first, userId, command })).rejects.toThrow("outside its root");
    await first.$transaction(tx => recordRuntimeOrphansTx(tx, userId, [{ kind: "replica", resourceId: objectKey,
      objectKey, snapshotRef: Prisma.DbNull }], new Date(0)));
    await observer.hostedRuntimeOrphan.updateMany({ where: { userId, kind: "replica", resourceId: objectKey }, data: { retiredAt: new Date() } });
    await expect(executeHostedRuntimeReplicaPutCommand({ prisma: first, userId,
      command: { ...command, uploads: [command.uploads[0]!] } })).rejects.toMatchObject({ code: "HOSTED_RUNTIME_RESOURCE_RETIRED" });
    expect(await observer.hostedRuntimePutDrain.count({ where: { userId } })).toBe(0);
  });

  it("keeps concurrent replica PUTs independent through revocation and account deletion", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    await prepareHostedRuntimeLaunch({ prisma: first, identity: runtime,
      runnerContainerName: "synthetic-replica-slot", workspaceVersion: "0",
      platformAiUsageAllowed: true, providerEgressTokenHash: null });
    const prefix = await hostedBrowserVaultReplicaUserPrefix({ userId });
    const admit = (writeId: string) => executeHostedRuntimeReplicaPutCommand({ prisma: first, userId,
      command: { operation: "admit", ...runtime, writeId, objectKey: `${prefix}${writeId}` } });
    const release = (writeId: string) => executeHostedRuntimeReplicaPutCommand({ prisma: second, userId,
      command: { operation: "release", writeId } });
    expect(await admit("synthetic-write-a")).toEqual({ applied: true });
    expect(await admit("synthetic-write-b")).toEqual({ applied: true });
    expect(await executeHostedRuntimeReplicaPutCommand({ prisma: first, userId, command: {
      operation: "admit", ...runtime, writeId: "synthetic-multipart-write", objectKey: `${prefix}synthetic-root.json`,
      multipart: { objectKey: `${prefix}synthetic-root.json`, uploadId: "synthetic-upload" },
    } })).toEqual({ applied: true });
    const multipartOutstanding = () => observer.hostedRuntimePutDrain.findUniqueOrThrow({ where: {
      userId_writeId: { userId, writeId: "replica:synthetic-multipart-write" },
    } });
    expect(await admit("synthetic-write-a")).toEqual({ applied: false });
    expect(await release("synthetic-write-a")).toEqual({ applied: true });
    const outstanding = () => observer.hostedRuntimePutDrain.findUniqueOrThrow({ where: {
      userId_writeId: { userId, writeId: "replica:synthetic-write-b" },
    } });
    expect(await outstanding()).toMatchObject({ completedAt: null, drainUntil: null });
    await retireHostedRuntime({ prisma: first, identity: runtime });
    await expect(admit("synthetic-write-c")).rejects.toMatchObject({ code: "HOSTED_RUNTIME_OWNER_STALE" });
    expect(await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: runtime,
      runnerContainerName: "wrong-slot" })).toBe(false);
    expect(await outstanding()).toMatchObject({ completedAt: null, drainUntil: null });
    expect(await releaseHostedRuntimeAfterRetirement({ prisma: first, identity: runtime,
      runnerContainerName: "synthetic-replica-slot" })).toBe(true);
    expect((await outstanding()).drainUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(await multipartOutstanding()).toMatchObject({ completedAt: null, drainUntil: null, uploadId: "synthetic-upload" });
    await observer.hostedMember.delete({ where: { id: userId } });
    expect(await release("synthetic-write-b")).toEqual({ applied: true });
    expect(await multipartOutstanding()).toMatchObject({ completedAt: null, drainUntil: null });
    expect(await release("synthetic-multipart-write")).toEqual({ applied: true });
    expect(await outstanding()).toMatchObject({ completedAt: expect.any(Date) });
  });

  it("settles an identical usage replay after revocation without charging twice or reopening the runtime owner", async () => {
    const { userId, runtime } = await launchedRuntime();
    const now = new Date();
    await observer.hostedMemberBillingRef.create({ data: {
      memberId: userId, currentBillingPlanCode: "launch_monthly",
      stripeSubscriptionLookupKey: `synthetic-subscription-${userId}`,
      currentPeriodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
      currentPeriodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
    } });
    const record = buildHostedLiveUsageRecord({ memberId: userId, sessionId: `synthetic-call-${userId}`,
      occurredAt: now.toISOString(), startDurationMs: 0, endDurationMs: 2_000 });
    const settle = () => recordHostedAiUsageRecordsAndSendLimitNotices({
      prisma: first, trustedUserId: userId, runtimeIdentity: runtime, accountAllowance: true,
      noticeDeliveryTarget: null, usage: [record],
    });
    expect(await settle()).toEqual({ recordedIds: [record.usageId], platformAiUsageAllowedAfter: true });
    const usage = await observer.hostedAiUsage.findUniqueOrThrow({ where: { id: record.usageId } });
    expect(usage.allowanceCostUsdMicros).toBeGreaterThan(0n);
    const spent = await observer.hostedAiUsagePeriod.findMany({ where: { memberId: userId }, select: { spentUsdMicros: true } });
    expect(spent).toEqual([{ spentUsdMicros: usage.allowanceCostUsdMicros }]);
    await second.$transaction(tx => revokeHostedRuntimeAiUsageTx(tx, runtime));
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toMatchObject({ platformAiUsageAllowed: false });
    expect(await settle()).toEqual({ recordedIds: [record.usageId], platformAiUsageAllowedAfter: true });
    expect(await observer.hostedAiUsage.count({ where: { memberId: userId } })).toBe(1);
    expect(await observer.hostedAiUsagePeriod.findMany({ where: { memberId: userId }, select: { spentUsdMicros: true } })).toEqual(spent);
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toMatchObject({ platformAiUsageAllowed: false });
  });

  it("binds provider credentials and delayed retirement to the current immutable target", async () => {
    const userId = await member();
    const runtime = identity((await claim(userId)).owner);
    const tokenHash = "a".repeat(64);
    await prepareHostedRuntimeLaunch({ prisma: first, identity: runtime,
      runnerContainerName: "synthetic-provider-slot", workspaceVersion: "0",
      platformAiUsageAllowed: true, providerEgressTokenHash: tokenHash });
    const authorize = (runnerContainerName: string | null, providerEgressTokenHash: string | null = null) =>
      authorizeHostedRuntimeProvider({ prisma: second, userId, runnerContainerName, providerEgressTokenHash, providerKind: "openai" }).then(result => result.owner);
    expect(await authorize("wrong-slot")).toBeNull();
    expect(await authorize(null, "b".repeat(64))).toBeNull();
    expect(await authorize(null, tokenHash)).toMatchObject({ attemptId: runtime.attemptId, platformAiUsageAllowed: true });
    await first.$transaction(tx => revokeHostedRuntimeAiUsageTx(tx, runtime));
    expect(await authorize("synthetic-provider-slot")).toMatchObject({ platformAiUsageAllowed: false });
    expect(await recordHostedRuntimeTargetRetired({ prisma: first, userId, runnerContainerName: "wrong-slot" })).toBe(false);
    await retireHostedRuntime({ prisma: first, identity: runtime, completed: true });
    await releaseHostedRuntimeAfterCompletion({ prisma: first, identity: runtime, runnerContainerName: "synthetic-provider-slot" });
    const retained = (await claim(userId)).owner;
    expect(retained).toMatchObject({ phase: "starting", runnerContainerName: "synthetic-provider-slot",
      generation: BigInt(runtime.generation) + 1n, completedAt: null });
    // A newer attempt can inherit A before its retirement notice arrives, but
    // irreversible native retirement makes A unusable for every generation.
    expect(await retireHostedRuntime({ prisma: first, identity: runtime, completed: false })).toBe(false);
    expect(await recordHostedRuntimeTargetRetired({ prisma: first, userId, runnerContainerName: "synthetic-provider-slot" })).toBe(true);
    const idle = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(idle).toEqual({ ...retained, phase: "idle", attemptId: null, processingMode: null,
      allocationId: null, runnerContainerName: null, workspaceVersion: null, providerEgressTokenHash: null,
      platformAiUsageAllowed: false, updatedAt: expect.any(Date) });
    // A committed command whose response was lost can be retried unchanged.
    expect(await recordHostedRuntimeTargetRetired({ prisma: first, userId, runnerContainerName: "synthetic-provider-slot" })).toBe(false);
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(idle);
    expect(await authorize(null, tokenHash)).toBeNull();
    const successor = identity((await claim(userId)).owner);
    await prepareHostedRuntimeLaunch({ prisma: first, identity: successor,
      runnerContainerName: "synthetic-successor-slot", workspaceVersion: "0",
      platformAiUsageAllowed: true, providerEgressTokenHash: null });
    const assigned = await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } });
    expect(await recordHostedRuntimeTargetRetired({ prisma: first, userId, runnerContainerName: "synthetic-provider-slot" })).toBe(false);
    expect(await observer.hostedRuntimeOwner.findUniqueOrThrow({ where: { userId } })).toEqual(assigned);
    expect(await authorize("synthetic-successor-slot")).toMatchObject({ attemptId: successor.attemptId });
    await observer.hostedMember.update({ where: { id: userId }, data: { suspendedAt: new Date() } });
    expect(await authorize("synthetic-successor-slot")).toMatchObject({ attemptId: successor.attemptId });
    expect(await claimHostedRuntime({ prisma: first, userId, processingMode: "default" }))
      .toEqual({ cutover: "postgres", status: "blocked", reason: "admission" });
  });

});

function identity(owner: HostedRuntimeOwner): HostedRuntimeIdentity {
  if (!owner.attemptId) throw new Error("Expected a claimed runtime.");
  return { userId: owner.userId, attemptId: owner.attemptId, generation: owner.generation.toString() };
}

async function backendPid(client: PrismaClient): Promise<number> {
  const [row] = await client.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
  if (!row) throw new Error("Missing PostgreSQL backend.");
  return row.pid;
}

async function waitBlocked(observer: PrismaClient, pid: number, blockerPid?: number): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const [row] = await observer.$queryRaw<Array<{ blockers: number[] }>>`
      SELECT pg_blocking_pids(${pid}::integer) AS blockers
    `;
    if (row && (blockerPid === undefined ? row.blockers.length > 0 : row.blockers.includes(blockerPid))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The competing operation did not reach the expected PostgreSQL lock.");
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => { resolve = accept; });
  return { promise, resolve };
}

async function snapshotSession(runtime: HostedRuntimeIdentity) {
  const snapshotId = `snapshot-${randomUUID()}`;
  const objectKey = await hostedWorkspaceSnapshotObjectKey({ userId: runtime.userId, snapshotId });
  return parseHostedWorkspaceSnapshotUploadSession({
    schema: "murph.hosted-workspace-snapshot-upload.v1", userId: runtime.userId,
    snapshotId, objectKey, attemptId: runtime.attemptId, leaseGeneration: runtime.generation,
    workspaceVersion: "0", expectedWorkspaceVersion: "0", createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    encryption: {
      scheme: HOSTED_WORKSPACE_SNAPSHOT_ENCRYPTION_SCHEME, rootKeyId: "synthetic-root", ivBase64: "synthetic-iv", wrappedDataKey: "synthetic-wrapped-key",
      aad: { schema: HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA, purpose: HOSTED_WORKSPACE_SNAPSHOT_V2_AAD_PURPOSE, userId: runtime.userId, objectKey, snapshotId },
    },
  });
}
