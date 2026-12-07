import { randomUUID } from "node:crypto";

import {
  HostedBillingStatus,
  Prisma,
} from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { HOSTED_MAILBOX_RETENTION_MS } from "@/src/lib/hosted-mailbox/store";
import { buildHostedAccessRestorationRuntimeEventId } from "@/src/lib/hosted-onboarding/member-access-runtime-handoff";
import {
  HOSTED_RUNTIME_PROGRESS_ACCESS_RESTORE_DRAIN_MS,
  readHostedRuntimeProgressHealth,
} from "@/src/lib/hosted-runtime-progress/alert-monitor";
import {
  recordHostedIngressAssistantInputStaged,
  recordHostedIngressDeliveryCommitted,
  recordHostedIngressRuntimeMilestone,
} from "@/src/lib/hosted-runtime-latency/store";
import { createPrismaClient } from "@/src/lib/prisma";
import { DEVICE_IMPORT_MEMBER_LIMIT, readDeviceImportRuntimeStates } from "@/src/lib/hosted-runtime-progress/device-import-observation";

const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
const runPostgresProof =
  process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";

if (
  runPostgresProof
  && (!databaseUrl || !isClearlyLocalPostgresUrl(databaseUrl))
) {
  throw new Error(
    "The runtime progress alert proof requires a local DATABASE_URL.",
  );
}

describe.skipIf(!runPostgresProof)(
  "hosted runtime progress alert PostgreSQL boundary",
  () => {
    it.each(["assistant.notification.requested", "member.action.requested"])("uses current allowance for imported %s without hiding deterministic heads", async (kind) => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const rollback = new Error("Rollback usage-pause proof.");
      const userId = `progress-usage-proof-${randomUUID()}`;
      const now = new Date("2026-08-10T16:00:00Z");
      const createdAt = new Date(+now - 60 * 60_000);
      let completed = false;
      try {
        await prisma.$transaction(async (tx) => {
          await tx.hostedMember.create({ data: {
            ...member(userId, HostedBillingStatus.active), usageCreditBalanceUsdMicros: 0n,
          } });
          await seedProgressLaneItems({ tx, userId, lane: "system", rows: [
            { createdAt, laneSeq: 1n, kind },
            { createdAt, laneSeq: 2n, kind: "device-sync.wake" },
          ] });
          await tx.hostedWorkspace.create({ data: { userId,
            redactedStatusJson: { hostedMailboxSystemImportedSeq: "2" },
          } });
          const read = () => readHostedRuntimeProgressHealth({ now, prisma: tx });
          await expect(read()).resolves.toMatchObject({ anomalous: false,
            excludedUsageBlockedSystemLaneCount: 1, stalledSystemLaneCount: 0 });
          // The monitor must not materialize an allowance period or acknowledge work.
          expect(await tx.hostedAiUsagePeriod.count({ where: { memberId: userId } })).toBe(0);
          expect(await tx.hostedMailboxLaneCounter.findUnique({
            where: { userId_lane: { userId, lane: "system" } },
          })).toMatchObject({ consumedSeq: 0n });
          await tx.hostedMember.update({ where: { id: userId }, data: { usageCreditBalanceUsdMicros: 1_000_000n } });
          await expect(read()).resolves.toMatchObject({ anomalous: true,
            excludedUsageBlockedSystemLaneCount: 0, stalledSystemLaneCount: 1, pendingItemCount: 2 });
          await tx.hostedMember.update({ where: { id: userId }, data: { usageCreditBalanceUsdMicros: 0n } });
          for (const dedupeKey of [
            "assistant.notification.requested:group-join:synthetic",
            "assistant.notification.requested:device-delivery-stalled:v1:synthetic",
          ]) {
            await tx.hostedMailboxItem.update({ where: { id: `${userId}-system-item-1` }, data: {
              kind: "assistant.notification.requested", dedupeKey,
            } });
            await expect(read()).resolves.toMatchObject({ anomalous: true, excludedUsageBlockedSystemLaneCount: 0 });
          }
          await tx.hostedMailboxItem.update({ where: { id: `${userId}-system-item-1` }, data: { kind: "device-sync.wake" } });
          await expect(read()).resolves.toMatchObject({ anomalous: true, excludedUsageBlockedSystemLaneCount: 0 });
          completed = true;
          throw rollback;
        }, { timeout: 30_000 });
      } catch (error) {
        if (error !== rollback) throw error;
      } finally {
        await prisma.$disconnect();
      }
      expect(completed).toBe(true);
    });

    it("ages work queued during a lapse from access restore with a drain allowance", async () => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const rollback = new Error("Rollback access-restore drain proof.");
      const userId = `progress-restore-proof-${randomUUID()}`;
      const now = new Date("2026-08-10T16:00:00Z");
      const lapsedAt = new Date(+now - 11 * 24 * 60 * 60_000);
      const restoredAt = new Date(+now - 2 * 60_000);
      const restoreKey = buildHostedAccessRestorationRuntimeEventId({
        memberId: userId,
        sourceEventId: "evt_restore_proof",
        sourceType: "stripe",
      });
      let completed = false;
      try {
        await prisma.$transaction(async (tx) => {
          await tx.hostedMember.create({ data: {
            ...member(userId, HostedBillingStatus.active), usageCreditBalanceUsdMicros: 1_000_000n,
          } });
          await seedProgressLaneItems({ tx, userId, lane: "system", rows: [
            { createdAt: lapsedAt, laneSeq: 1n, kind: "member.action.completed" },
            { createdAt: new Date(+lapsedAt + 60_000), laneSeq: 2n },
            {
              createdAt: restoredAt,
              dedupeKey: restoreKey,
              kind: "runtime.maintenance-requested",
              laneSeq: 3n,
            },
          ] });
          await tx.hostedWorkspace.create({ data: { userId,
            redactedStatusJson: { hostedMailboxSystemImportedSeq: "3" },
          } });
          const read = (at = now) => readHostedRuntimeProgressHealth({ now: at, prisma: tx });
          await expect(read()).resolves.toMatchObject({
            anomalous: false, stalledSystemLaneCount: 0,
          });
          const drainEnd = +restoredAt + HOSTED_RUNTIME_PROGRESS_ACCESS_RESTORE_DRAIN_MS;
          await expect(read(new Date(drainEnd - 1))).resolves.toMatchObject({
            anomalous: false, stalledSystemLaneCount: 0,
          });
          // A restore that never drains still alerts, aged from the restore.
          await expect(read(new Date(drainEnd))).resolves.toMatchObject({
            anomalous: true,
            oldestStalledAgeMs: HOSTED_RUNTIME_PROGRESS_ACCESS_RESTORE_DRAIN_MS,
            pendingItemCount: 3,
            stalledSystemLaneCount: 1,
          });
          // Once the marker is handled, later work follows the ordinary clock.
          const afterRestore = new Date(+restoredAt + 60_000);
          await tx.hostedMailboxItem.create({ data: {
            createdAt: afterRestore,
            dedupeKey: `${userId}-system-dedupe-4`,
            id: `${userId}-system-item-4`,
            kind: "device-sync.wake",
            lane: "system",
            laneSeq: 4n,
            occurredAt: afterRestore,
            payloadSchema: "murph.runtime-progress-proof.v1",
            userId,
          } });
          await tx.hostedMailboxLaneCounter.update({
            where: { userId_lane: { userId, lane: "system" } },
            data: { consumedSeq: 3n, nextSeq: 5n },
          });
          await expect(read(new Date(+afterRestore + 15 * 60_000))).resolves.toMatchObject({
            anomalous: true, stalledSystemLaneCount: 1,
          });
          await tx.hostedMailboxLaneCounter.update({
            where: { userId_lane: { userId, lane: "system" } },
            data: { consumedSeq: 0n },
          });
          // Only the access-restored marker moves the clock.
          await tx.hostedMailboxItem.update({ where: { id: `${userId}-system-item-3` }, data: {
            dedupeKey: "runtime-control:group-share-projection:synthetic",
          } });
          await expect(read()).resolves.toMatchObject({
            anomalous: true, oldestStalledAgeMs: +now - +lapsedAt, stalledSystemLaneCount: 1,
          });
          completed = true;
          throw rollback;
        }, { timeout: 30_000 });
      } catch (error) {
        if (error !== rollback) throw error;
      } finally {
        await prisma.$disconnect();
      }
      expect(completed).toBe(true);
    });

    it("ages an unimported suffix independently of a usage-paused notification", async () => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const rollback = new Error("Rollback fresh-suffix proof.");
      const userId = `progress-suffix-proof-${randomUUID()}`;
      const now = new Date("2026-08-10T16:00:00Z");
      const old = new Date(+now - 60 * 60_000);
      const fresh = new Date(+now - 60_000);
      let completed = false;
      try {
        await prisma.$transaction(async (tx) => {
          await tx.hostedMember.create({ data: {
            ...member(userId, HostedBillingStatus.active), usageCreditBalanceUsdMicros: 0n,
          } });
          await seedProgressLaneItems({ tx, userId, lane: "system", rows: [
            { createdAt: old, laneSeq: 1n, kind: "assistant.notification.requested" },
            { createdAt: old, laneSeq: 2n, kind: "device-sync.wake" },
            { createdAt: fresh, laneSeq: 3n, kind: "device-sync.wake" },
            { createdAt: now, laneSeq: 4n, kind: "device-sync.wake" },
          ] });
          await tx.hostedWorkspace.create({ data: { userId,
            redactedStatusJson: { hostedMailboxSystemImportedSeq: "2" },
          } });
          const read = (at = now) => readHostedRuntimeProgressHealth({ now: at, prisma: tx });
          await expect(read()).resolves.toMatchObject({ anomalous: false,
            excludedUsageBlockedSystemLaneCount: 1 });
          await expect(read(new Date(+fresh + 15 * 60_000 - 1))).resolves
            .toMatchObject({ anomalous: false, excludedUsageBlockedSystemLaneCount: 1 });
          // The newer fourth row cannot reset the third row's exact stall boundary.
          await expect(read(new Date(+fresh + 15 * 60_000))).resolves
            .toMatchObject({ anomalous: true, excludedUsageBlockedSystemLaneCount: 0 });
          await tx.hostedWorkspace.update({ where: { userId }, data: {
            redactedStatusJson: { hostedMailboxSystemImportedSeq: "3" },
          } });
          await expect(read(new Date(+fresh + 15 * 60_000))).resolves
            .toMatchObject({ anomalous: false, excludedUsageBlockedSystemLaneCount: 1 });
          await tx.hostedMember.update({ where: { id: userId }, data: {
            usageCreditBalanceUsdMicros: 1_000_000n,
          } });
          await expect(read()).resolves.toMatchObject({ anomalous: true,
            excludedUsageBlockedSystemLaneCount: 0 });
          expect(await tx.hostedMailboxLaneCounter.findUnique({
            where: { userId_lane: { userId, lane: "system" } },
          })).toMatchObject({ consumedSeq: 0n });
          expect(await tx.hostedAiUsagePeriod.count({ where: { memberId: userId } })).toBe(0);
          completed = true;
          throw rollback;
        }, { timeout: 30_000 });
      } catch (error) {
        if (error !== rollback) throw error;
      } finally {
        await prisma.$disconnect();
      }
      expect(completed).toBe(true);
    });

    it("binds device import checkpoint deadlines to the active owner's latest foreground trace", async () => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const now = new Date("2026-08-12T16:00:00Z");
      const acceptedAt = new Date(+now - 10 * 60_000);
      const evidence = { assistant: { runtimeLeaseGeneration: "7",
        checkpointPublicationExpectedByEpochMs: +now + 5 * 60_000,
        terminalReplyCommittedAtEpochMs: +now - 5 * 60_000 } };
      try {
        await prisma.$transaction(async tx => {
          await tx.$executeRaw`CREATE TEMP TABLE hosted_workspace (
            user_id text PRIMARY KEY, next_wake_at timestamp(3), next_wake_reason text
          ) ON COMMIT DROP`;
          await tx.$executeRaw`CREATE TEMP TABLE hosted_runtime_owner (
            user_id text PRIMARY KEY, attempt_id text, generation bigint,
            phase text, processing_mode text, completed_at timestamp(3)
          ) ON COMMIT DROP`;
          await tx.$executeRaw`CREATE TEMP TABLE hosted_ingress_latency_trace (
            id text PRIMARY KEY, user_id text, accepted_at timestamp(3),
            runtime_attempt_id text, phase_breakdown_json jsonb
          ) ON COMMIT DROP`;
          await tx.$executeRaw`CREATE INDEX ON hosted_ingress_latency_trace (user_id, accepted_at)`;
          await tx.$executeRaw`INSERT INTO hosted_workspace
            SELECT 'synthetic-' || n, ${acceptedAt}, 'device-sync.reconcile'
            FROM generate_series(1, ${DEVICE_IMPORT_MEMBER_LIMIT}::int) n`;
          await tx.$executeRaw`INSERT INTO hosted_runtime_owner VALUES
            ('synthetic-1', 'attempt-1', 7, 'active', 'default', NULL)`;
          await tx.$executeRaw`INSERT INTO hosted_ingress_latency_trace VALUES
            ('trace-1', 'synthetic-1', ${acceptedAt}, 'attempt-1', ${JSON.stringify(evidence)}::jsonb),
            ('foreign-trace', 'synthetic-2', ${now}, 'attempt-1', ${JSON.stringify(evidence)}::jsonb)`;
          const read = () => readDeviceImportRuntimeStates({ userIds: ["synthetic-1"], now, prisma: tx });
          expect(await read()).toEqual([{
            userId: "synthetic-1", nextWakeAt: acceptedAt, nextWakeReason: "device-sync.reconcile",
            attemptId: "attempt-1", foregroundAcceptedAt: acceptedAt,
            checkpointEvidence: { assistant: {
              checkpointPublicationExpectedByEpochMs: evidence.assistant.checkpointPublicationExpectedByEpochMs,
              terminalReplyCommittedAtEpochMs: evidence.assistant.terminalReplyCommittedAtEpochMs,
              terminalNonReplyCommittedAtEpochMs: null,
            } },
          }]);
          for (const patch of [
            Prisma.sql`phase = 'idle'`, Prisma.sql`processing_mode = 'system_mailbox'`,
            Prisma.sql`completed_at = ${now}`, Prisma.sql`attempt_id = 'another-attempt'`,
            Prisma.sql`generation = 8`,
          ]) {
            await tx.$executeRaw(Prisma.sql`UPDATE hosted_runtime_owner SET ${patch}`);
            expect(await read()).toMatchObject([{ attemptId: null, checkpointEvidence: null }]);
            await tx.$executeRaw`UPDATE hosted_runtime_owner SET phase = 'active', processing_mode = 'default',
              completed_at = NULL, attempt_id = 'attempt-1', generation = 7`;
          }
          // Do not fall back to an older completed turn if the newest one has
          // missing or malformed evidence, or belongs to another attempt.
          for (const [attempt, value] of [
            ["another-attempt", evidence], ["attempt-1", {}],
            ["attempt-1", { assistant: { runtimeLeaseGeneration: "6" } }],
          ] as const) {
            await tx.$executeRaw`INSERT INTO hosted_ingress_latency_trace VALUES
              ('latest', 'synthetic-1', ${now}, ${attempt}, ${JSON.stringify(value)}::jsonb)`;
            expect(await read()).toMatchObject([{ attemptId: null, checkpointEvidence: null }]);
            await tx.$executeRaw`DELETE FROM hosted_ingress_latency_trace WHERE id = 'latest'`;
          }
          await tx.$executeRaw`UPDATE hosted_ingress_latency_trace SET accepted_at = ${new Date(+now + 1)} WHERE id = 'trace-1'`;
          expect(await read()).toMatchObject([{ attemptId: null }]);
          await tx.$executeRaw`UPDATE hosted_ingress_latency_trace SET accepted_at = ${new Date(+now - 3 * 60 * 60_000)} WHERE id = 'trace-1'`;
          expect(await read()).toMatchObject([{ attemptId: null }]);
          await tx.$executeRaw`UPDATE hosted_ingress_latency_trace SET accepted_at = ${acceptedAt} WHERE id = 'trace-1'`;
          const userIds = Array.from({ length: DEVICE_IMPORT_MEMBER_LIMIT }, (_, index) => `synthetic-${index + 1}`);
          const maximum = await readDeviceImportRuntimeStates({ userIds, now, prisma: tx });
          expect(maximum).toHaveLength(DEVICE_IMPORT_MEMBER_LIMIT);
          expect(maximum.filter(row => row.attemptId !== null)).toHaveLength(1);
          expect(await readDeviceImportRuntimeStates({ userIds: [], now, prisma: tx })).toEqual([]);
          await expect(readDeviceImportRuntimeStates({ userIds: [...userIds, "overflow"], now, prisma: tx }))
            .rejects.toThrow("Too many device import members");
        }, { timeout: 15_000 });
      } finally { await prisma.$disconnect(); }
    });

    it("waits for the exact delivered email's checkpoint, then alerts at its expired deadline", async () => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const userId = `progress-email-proof-${randomUUID()}`;
      const acceptedAt = new Date("2026-08-10T15:00:00.000Z");
      const now = new Date("2026-08-10T15:20:00.000Z");
      const deadline = "2026-08-10T15:30:00.000Z";
      const extendedDeadline = "2026-08-10T15:40:00.000Z";
      const mailboxItemId = `${userId}-conversation-item-1`;
      const runtimeAttemptId = "attempt_email_completion";
      try {
        await prisma.hostedMember.create({ data: member(userId, HostedBillingStatus.active) });
        await seedProgressLane({ createdAt: acceptedAt, lane: "conversation", tx: prisma, userId });
        await expect(recordHostedIngressAssistantInputStaged({
          authenticatedUserId: userId, mailboxItemId, assistantInputId: `${userId}-input`,
          source: "email", at: acceptedAt, runtimeAttemptId, prisma,
        })).resolves.toMatchObject({ recorded: true });
        const completion = {
          authenticatedUserId: userId, mailboxItemIds: [mailboxItemId], source: "email" as const,
          at: "2026-08-10T15:05:00.000Z", checkpointPublicationExpectedBy: deadline,
          runtimeAttemptId, runtimeLeaseGeneration: "2", prisma,
        };
        // Wrong item, member, or channel must not produce completion evidence.
        for (const override of [
          { mailboxItemIds: ["unrelated_mailbox"] },
          { authenticatedUserId: "unrelated_member" },
          { source: "telegram" as const },
        ]) {
          await expect(recordHostedIngressDeliveryCommitted({ ...completion, ...override }))
            .resolves.toMatchObject({ recorded: false });
        }
        await expect(readHostedRuntimeProgressHealth({ now, prisma }))
          .resolves.toMatchObject({ stalledConversationLaneCount: 1 });
        await expect(recordHostedIngressDeliveryCommitted(completion))
          .resolves.toMatchObject({ recorded: true });
        await expect(readHostedRuntimeProgressHealth({ now, prisma }))
          .resolves.toMatchObject({ stalledConversationLaneCount: 0 });
        expect((await prisma.hostedMailboxItem.findUniqueOrThrow({ where: { id: mailboxItemId } })).consumedAt).toBeNull();
        await expect(readHostedRuntimeProgressHealth({ now: new Date(deadline), prisma }))
          .resolves.toMatchObject({ stalledConversationLaneCount: 0 });
        await expect(readHostedRuntimeProgressHealth({ now: new Date(Date.parse(deadline) + 1), prisma }))
          .resolves.toMatchObject({ stalledConversationLaneCount: 1, oldestStalledAgeMs: 30 * 60_000 + 1 });
        // The runtime's actual idle deadline can advance; stale leases cannot extend it.
        await recordHostedIngressRuntimeMilestone({
          authenticatedUserId: userId, source: "email", runtimeAttemptId: "attempt_resumed",
          runtimeLeaseGeneration: "3", milestone: "checkpoint_publication_expected_by",
          at: extendedDeadline, prisma,
        });
        await recordHostedIngressDeliveryCommitted({
          ...completion, checkpointPublicationExpectedBy: "2026-08-10T18:00:00.000Z",
        });
        await expect(readHostedRuntimeProgressHealth({ now: new Date(extendedDeadline), prisma }))
          .resolves.toMatchObject({ stalledConversationLaneCount: 0 });
        await expect(readHostedRuntimeProgressHealth({ now: new Date(Date.parse(extendedDeadline) + 1), prisma }))
          .resolves.toMatchObject({ stalledConversationLaneCount: 1 });
      } finally {
        await prisma.hostedMember.deleteMany({ where: { id: userId } });
        await prisma.$disconnect();
      }
    }, 60_000);

    it.each([
      "member.activated",
      "device-sync.wake",
      "meal-photo.captured",
      "clinical-records.sync-requested",
      "clinical-records.apple-batch",
      "clinical-records.enrichment-requested",
    ])("bounds %s deferral to imported work and the current owner's latest completed foreground input", async (kind) => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const userId = `progress-activation-proof-${randomUUID()}`;
      const acceptedAt = new Date("2026-08-10T15:00:00Z");
      const foregroundAt = new Date("2026-08-10T15:12:00Z");
      const completedAt = new Date("2026-08-10T15:14:00Z");
      const now = new Date("2026-08-10T15:20:00Z");
      const checkpointedAt = new Date("2026-08-10T15:10:00Z");
      const deadline = new Date("2026-08-10T15:24:00Z");
      const runtimeAttemptId = "activation-proof-attempt";
      const mailboxItemId = `${userId}-conversation-item-1`;
      const assertStalled = async (count: number, at = now) => {
        await expect(readHostedRuntimeProgressHealth({ now: at, prisma }))
          .resolves.toMatchObject({ stalledSystemLaneCount: count });
      };
      try {
        // Keep usage allowed so only foreground checkpoint evidence defers alerts.
        await prisma.hostedMember.create({ data: {
          ...member(userId, HostedBillingStatus.active), usageCreditBalanceUsdMicros: 1_000_000n,
        } });
        await seedProgressLane({ createdAt: acceptedAt, kind, lane: "system", tx: prisma, userId });
        await seedProgressLane({ createdAt: foregroundAt, lane: "conversation", tx: prisma, userId });
        // Production shape: the progress counter starts at zero and advances
        // independently of the lease generation (first owner lease is 1+).
        await prisma.hostedWorkspace.create({ data: {
          userId, checkpointedAt, systemMailboxProgressGeneration: 0n,
          redactedStatusJson: { hostedMailboxSystemImportedSeq: "1" },
        } });
        await prisma.hostedRuntimeOwner.create({ data: {
          userId, phase: "active", processingMode: "default",
          attemptId: runtimeAttemptId, generation: 2n, acceptedAt,
          allocationId: `${userId}-allocation`, runnerContainerName: `${userId}-runner`,
          workspaceVersion: 1n,
        } });
        await recordHostedIngressAssistantInputStaged({
          authenticatedUserId: userId, mailboxItemId, assistantInputId: `${userId}-input`,
          source: "email", at: foregroundAt, runtimeAttemptId, prisma,
        });
        await assertStalled(1);
        await recordHostedIngressDeliveryCommitted({
          authenticatedUserId: userId, mailboxItemIds: [mailboxItemId], source: "email",
          at: completedAt.toISOString(), checkpointPublicationExpectedBy: deadline.toISOString(),
          runtimeAttemptId, runtimeLeaseGeneration: "2", prisma,
        });
        // Exact conversation consumption must not erase its checkpoint expectation.
        await prisma.hostedMailboxItem.update({ where: { id: mailboxItemId }, data: { consumedAt: completedAt } });
        await assertStalled(0);
        await assertStalled(0, deadline);
        await assertStalled(1, new Date(+deadline + 1));
        for (const override of [
          { phase: "idle", attemptId: null }, { phase: "retiring" }, { processingMode: "system_mailbox" },
          { attemptId: "another-attempt" }, { generation: 3n }, { completedAt },
        ]) {
          await prisma.hostedRuntimeOwner.update({ where: { userId }, data: override });
          await assertStalled(1);
          await prisma.hostedRuntimeOwner.update({ where: { userId }, data: {
            phase: "active", processingMode: "default", attemptId: runtimeAttemptId,
            generation: 2n, completedAt: null,
          } });
        }
        for (const systemMailboxProgressGeneration of [null, 2n, 9n]) {
          await prisma.hostedWorkspace.update({ where: { userId }, data: { systemMailboxProgressGeneration } });
          await assertStalled(0);
        }
        // Status-only canonical receipt-log commits advance checkpointed_at
        // without finishing the full snapshot checkpoint.
        await prisma.hostedWorkspace.update({ where: { userId }, data: {
          checkpointedAt: new Date(+completedAt + 60_000),
          redactedStatusJson: {
            hostedMailboxSystemImportedSeq: "1",
            hostedCanonicalWriteReceiptLogSha256: "a".repeat(64),
          },
        } });
        await assertStalled(0);
        await assertStalled(1, new Date(+deadline + 1));
        await prisma.hostedWorkspace.update({ where: { userId }, data: {
          systemMailboxProgressGeneration: 0n, checkpointedAt,
          redactedStatusJson: { hostedMailboxSystemImportedSeq: "1" },
        } });
        for (const override of [
          { redactedStatusJson: { hostedMailboxSystemImportedSeq: "0" } },
          { checkpointedAt: completedAt },
        ]) {
          await prisma.hostedWorkspace.update({ where: { userId }, data: override });
          await assertStalled(1);
          await prisma.hostedWorkspace.update({ where: { userId }, data: {
            systemMailboxProgressGeneration: 0n, checkpointedAt,
            redactedStatusJson: { hostedMailboxSystemImportedSeq: "1" },
          } });
        }
        // A newer trace without completion must not fall back to old evidence.
        const trace = await prisma.hostedIngressLatencyTrace.findUniqueOrThrow({ where: { mailboxItemId } });
        const newerAt = new Date("2026-08-10T15:19:00Z");
        await prisma.hostedMailboxItem.create({ data: {
          id: `${userId}-newer-item`, userId, lane: "conversation", laneSeq: 2n,
          kind: "conversation.message", dedupeKey: `${userId}-newer-item`,
          occurredAt: newerAt, createdAt: newerAt, consumedAt: newerAt,
          payloadSchema: "murph.runtime-progress-proof.v1",
        } });
        await prisma.hostedMailboxLaneCounter.update({
          where: { userId_lane: { userId, lane: "conversation" } }, data: { nextSeq: 3n },
        });
        await prisma.hostedIngressLatencyTrace.create({ data: {
          id: `${userId}-latest-trace`, userId, source: "email", mailboxLane: "conversation",
          mailboxItemId: `${userId}-newer-item`, mailboxLaneSeq: 2n,
          acceptedAt: newerAt, runtimeAttemptId,
          phaseBreakdownJson: {},
        } });
        await assertStalled(1);
        await prisma.hostedIngressLatencyTrace.delete({ where: { id: `${userId}-latest-trace` } });
        await prisma.hostedIngressLatencyTrace.update({ where: { id: trace.id }, data: {
          phaseBreakdownJson: { assistant: {
            terminalReplyCommittedAtEpochMs: +completedAt,
            checkpointPublicationExpectedByEpochMs: +deadline,
            runtimeLeaseGeneration: "1",
          } },
        } });
        await assertStalled(1);
      } finally {
        await prisma.hostedRuntimeOwner.deleteMany({ where: { userId } });
        await prisma.hostedIngressLatencyTrace.deleteMany({ where: { userId } });
        await prisma.hostedMember.deleteMany({ where: { id: userId } });
        await prisma.$disconnect();
      }
    }, 60_000);

    it("filters exact runtime authority and usage pauses", async () => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const rollback = new Error("Rollback runtime progress PostgreSQL proof.");
      const prefix = `progress-proof-${randomUUID()}`;
      const now = new Date("2026-08-10T16:00:00.000Z");
      let proofCompleted = false;

      try {
        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw<Array<{ set_config: string }>>(Prisma.sql`
            SELECT set_config('statement_timeout', '180s', true)
          `);
          const activePersonal = `${prefix}-active-personal`;
          const revokedPersonal = `${prefix}-revoked-personal`;
          const activeOwner = `${prefix}-active-owner`;
          const inactiveOwner = `${prefix}-inactive-owner`;
          const activeParticipant = `${prefix}-active-participant`;
          const consentRevokedParticipant =
            `${prefix}-consent-revoked-participant`;
          const inactiveParticipant = `${prefix}-inactive-participant`;
          const removedParticipant = `${prefix}-removed-participant`;
          const revokedOwner = `${prefix}-revoked-owner`;
          const staleParticipant = `${prefix}-stale-participant`;
          const suspendedParticipant = `${prefix}-suspended-participant`;
          const activeOwnerContainer = `${prefix}-active-owner-container`;
          const participantContainer = `${prefix}-participant-container`;
          const revokedContainer = `${prefix}-revoked-container`;

          await tx.hostedMember.createMany({
            data: [
              member(activePersonal, HostedBillingStatus.active),
              member(revokedPersonal, HostedBillingStatus.active),
              member(activeOwner, HostedBillingStatus.active),
              member(inactiveOwner, HostedBillingStatus.not_started),
              member(activeParticipant, HostedBillingStatus.active),
              member(
                consentRevokedParticipant,
                HostedBillingStatus.active,
              ),
              member(inactiveParticipant, HostedBillingStatus.not_started),
              member(removedParticipant, HostedBillingStatus.active),
              member(revokedOwner, HostedBillingStatus.active),
              member(staleParticipant, HostedBillingStatus.active),
              {
                ...member(
                  suspendedParticipant,
                  HostedBillingStatus.active,
                ),
                suspendedAt: now,
              },
              member(activeOwnerContainer, HostedBillingStatus.not_started),
              member(participantContainer, HostedBillingStatus.not_started),
              member(revokedContainer, HostedBillingStatus.not_started),
            ],
          });
          await tx.hostedConsentGrant.createMany({
            data: [
              revokedConsent(revokedPersonal, now),
              revokedConsent(revokedOwner, now),
              revokedConsent(consentRevokedParticipant, now),
            ],
          });
          await tx.hostedThreadContainer.createMany({
            data: [
              {
                memberId: activeOwnerContainer,
                ownerMemberId: activeOwner,
              },
              {
                memberId: participantContainer,
                ownerMemberId: inactiveOwner,
              },
              {
                memberId: revokedContainer,
                ownerMemberId: revokedOwner,
              },
            ],
          });
          await tx.hostedThreadContainerParticipant.create({
            data: {
              containerMemberId: participantContainer,
              firstSeenAt: now,
              handleLookupKey: `${prefix}-participant-handle`,
              lastSeenAt: now,
              participantMemberId: activeParticipant,
            },
          });
          await tx.hostedThreadContainerParticipant.createMany({
            data: [
              {
                containerMemberId: revokedContainer,
                firstSeenAt: now,
                handleLookupKey: `${prefix}-inactive-handle`,
                lastSeenAt: now,
                participantMemberId: inactiveParticipant,
              },
              {
                containerMemberId: revokedContainer,
                firstSeenAt: now,
                handleLookupKey: `${prefix}-consent-revoked-handle`,
                lastSeenAt: now,
                participantMemberId: consentRevokedParticipant,
              },
              {
                containerMemberId: revokedContainer,
                firstSeenAt: now,
                handleLookupKey: `${prefix}-suspended-handle`,
                lastSeenAt: now,
                participantMemberId: suspendedParticipant,
              },
              {
                containerMemberId: revokedContainer,
                firstSeenAt: now,
                handleLookupKey: `${prefix}-removed-handle`,
                lastSeenAt: now,
                participantMemberId: removedParticipant,
                removedAt: now,
              },
              {
                containerMemberId: revokedContainer,
                firstSeenAt: new Date(now.getTime() - 8 * 86_400_000),
                handleLookupKey: `${prefix}-stale-handle`,
                lastSeenAt: new Date(now.getTime() - 8 * 86_400_000),
                participantMemberId: staleParticipant,
              },
            ],
          });

          const staleAt = new Date(now.getTime() - 60 * 60_000);
          for (const userId of [
            activePersonal,
            revokedPersonal,
            activeOwnerContainer,
            participantContainer,
            revokedContainer,
          ]) {
            await seedProgressLane({
              createdAt: staleAt,
              lane: "system",
              tx,
              userId,
            });
          }

          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            excludedInactiveLaneCount: 2,
            scanTruncated: false,
            stalledLaneCount: 3,
            stalledRuntimeCount: 3,
            stalledSystemLaneCount: 3,
          });

          const resumedMember = `${prefix}-resumed`;
          const blockedMember = `${prefix}-blocked`;
          const consumedResumeMember = `${prefix}-consumed-resume`;
          const preDenialMember = `${prefix}-pre-denial`;
          await tx.hostedMember.createMany({
            data: [
              member(resumedMember, HostedBillingStatus.active),
              member(blockedMember, HostedBillingStatus.active),
              member(consumedResumeMember, HostedBillingStatus.active),
              member(preDenialMember, HostedBillingStatus.active),
            ],
          });
          const deniedAt = new Date(now.getTime() - 50 * 60_000);
          const resumedAt = new Date(now.getTime() - 15 * 60_000 + 1);
          await seedProgressLane({
            aiUsageDeniedAt: deniedAt,
            createdAt: staleAt,
            lane: "conversation",
            tx,
            userId: resumedMember,
          });
          await seedProgressTrace({
            assistantInputStagedAt: new Date(now.getTime() - 10 * 60_000),
            providerStartAt: resumedAt,
            tx,
            userId: resumedMember,
          });
          await seedProgressLane({
            aiUsageDeniedAt: deniedAt,
            createdAt: staleAt,
            lane: "conversation",
            tx,
            userId: blockedMember,
          });
          await seedProgressLane({
            aiUsageDeniedAt: deniedAt,
            consumedAt: resumedAt,
            createdAt: staleAt,
            lane: "conversation",
            tx,
            userId: consumedResumeMember,
          });
          await seedProgressLane({
            aiUsageDeniedAt: deniedAt,
            createdAt: staleAt,
            lane: "conversation",
            tx,
            userId: preDenialMember,
          });
          await seedProgressTrace({
            deliveryAcceptedAt: deniedAt,
            tx,
            userId: preDenialMember,
          });

          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            excludedUsageBlockedConversationLaneCount: 1,
            stalledConversationLaneCount: 1,
            stalledLaneCount: 4,
          });
          await expect(readHostedRuntimeProgressHealth({
            now: new Date(now.getTime() + 1),
            prisma: tx,
          })).resolves.toMatchObject({
            excludedUsageBlockedConversationLaneCount: 1,
            oldestStalledAgeMs: 60 * 60_000 + 1,
            stalledConversationLaneCount: 2,
            stalledLaneCount: 5,
          });

          const invalidMember = `${prefix}-invalid-chronology`;
          await tx.hostedMember.create({
            data: member(invalidMember, HostedBillingStatus.active),
          });
          await seedProgressLane({
            aiUsageDeniedAt: new Date(now.getTime() + 1),
            createdAt: new Date(now.getTime() - 1_000),
            lane: "conversation",
            tx,
            userId: invalidMember,
          });
          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            invalidRowCount: 1,
          });

          const futureEvidenceMember = `${prefix}-future-evidence`;
          await tx.hostedMember.create({
            data: member(futureEvidenceMember, HostedBillingStatus.active),
          });
          await seedProgressLane({
            aiUsageDeniedAt: deniedAt,
            createdAt: staleAt,
            lane: "conversation",
            tx,
            userId: futureEvidenceMember,
          });
          await seedProgressTrace({
            providerStartAt: new Date(now.getTime() + 1),
            tx,
            userId: futureEvidenceMember,
          });
          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            invalidRowCount: 2,
          });

          proofCompleted = true;
          throw rollback;
        }, {
          maxWait: 10_000,
          timeout: 210_000,
        }).catch((error: unknown) => {
          if (error !== rollback) {
            throw error;
          }
        });
        expect(proofCompleted).toBe(true);
      } finally {
        await prisma.$disconnect();
      }
    }, 240_000);

    describe.each(["inactive", "active"] as const)("candidate cap with %s members", (access) => {
      const prefix = `progress-cap-proof-${randomUUID()}`;
      const now = new Date("2026-08-10T16:00:00.000Z");
      let prisma: ReturnType<typeof createPrismaClient> | null = null;

      beforeAll(async () => {
        prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
        // Commit fixture setup separately so one complete production scan owns
        // its transaction budget, independently of bulk seeding and other cases.
        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw(Prisma.sql`
            SELECT set_config('statement_timeout', '180s', true)
          `);
          await seedExcludedCapRows({ now, prefix, tx });
          if (access === "active") {
            await tx.$executeRaw(Prisma.sql`
              UPDATE hosted_member
              SET billing_status = 'active', updated_at = ${now}
              WHERE id LIKE ${`${prefix}-cap-inactive-%`}
            `);
          }
          await tx.$executeRaw(Prisma.sql`
            ANALYZE hosted_member, hosted_mailbox_lane_counter,
              hosted_workspace, hosted_mailbox_item
          `);
        }, { maxWait: 10_000, timeout: 210_000 });
      }, 240_000);

      afterAll(async () => {
        if (!prisma) return;
        try {
          await prisma.hostedMember.deleteMany({
            where: { id: { startsWith: prefix } },
          });
        } finally {
          await prisma.$disconnect();
        }
      }, 240_000);

      it("keeps the full candidate cap and exact runtime authority", async () => {
        if (!prisma) throw new Error("Expected the isolated cap fixture database.");
        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw(Prisma.sql`
            SELECT set_config('statement_timeout', '180s', true)
          `);
          if (access === "active") {
            const suffixLookupPlan = await tx.$queryRaw<
              Array<{ "QUERY PLAN": string }>
            >(Prisma.sql`
              EXPLAIN (COSTS OFF)
              SELECT mailbox_item.created_at
              FROM hosted_mailbox_item AS mailbox_item
              WHERE mailbox_item.user_id = ${`${prefix}-cap-inactive-1`}
                AND mailbox_item.lane = 'system'
                AND mailbox_item.lane_seq > 1
                AND mailbox_item.created_at
                  > ${new Date(now.getTime() - HOSTED_MAILBOX_RETENTION_MS)}
                AND (
                  mailbox_item.expires_at IS NULL
                  OR mailbox_item.expires_at > ${now}
                )
              ORDER BY mailbox_item.lane_seq ASC
              LIMIT 1
            `);
            expect(
              suffixLookupPlan.map((row) => row["QUERY PLAN"]).join("\n"),
            ).toMatch(
              /hosted_mailbox_item_user_id_lane_lane_seq_(?:idx|key)/,
            );
          }
          const health = await readHostedRuntimeProgressHealth({ now, prisma: tx });
          expect(health).toMatchObject({
            excludedInactiveLaneCount: access === "inactive" ? 20_000 : 0,
            scanTruncated: true,
            stalledLaneCount: access === "active" ? 20_000 : 0,
            stalledRuntimeCount: access === "active" ? 20_000 : 0,
          });
          if (access === "active") expect(health.anomalous).toBe(true);
        }, { maxWait: 10_000, timeout: 210_000 });
      }, 240_000);
    });

    it("selects the true unstamped conversation head and leaves system semantics unchanged", async () => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const rollback = new Error("Rollback lane-aware progress PostgreSQL proof.");
      const prefix = `progress-lane-proof-${randomUUID()}`;
      const now = new Date("2026-08-10T16:00:00.000Z");
      const staleAt = new Date(now.getTime() - 60 * 60_000);
      let proofCompleted = false;

      try {
        await prisma.$transaction(async (tx) => {
          const mixedConversation = `${prefix}-mixed-conversation`;
          const allStampedConversation = `${prefix}-all-stamped-conversation`;
          const stampedSystem = `${prefix}-stamped-system`;
          const usageDeniedConversation = `${prefix}-usage-denied-conversation`;
          const expiredConversation = `${prefix}-retained-out-conversation`;
          await tx.hostedMember.createMany({
            data: [
              mixedConversation,
              allStampedConversation,
              stampedSystem,
              usageDeniedConversation,
              expiredConversation,
            ].map((id) => member(id, HostedBillingStatus.active)),
          });

          await seedProgressLaneItems({
            lane: "conversation",
            rows: [
              { createdAt: staleAt, laneSeq: 1n },
              {
                aiUsageDeniedAt: new Date(now.getTime() - 30 * 60_000),
                consumedAt: new Date(now.getTime() - 20 * 60_000),
                createdAt: new Date(staleAt.getTime() + 1_000),
                laneSeq: 2n,
              },
              {
                consumedAt: new Date(now.getTime() - 10 * 60_000),
                createdAt: new Date(staleAt.getTime() + 2_000),
                laneSeq: 3n,
              },
            ],
            tx,
            userId: mixedConversation,
          });
          await seedProgressLaneItems({
            lane: "conversation",
            rows: [
              {
                consumedAt: new Date(now.getTime() - 20 * 60_000),
                createdAt: staleAt,
                laneSeq: 1n,
              },
              {
                consumedAt: new Date(now.getTime() - 10 * 60_000),
                createdAt: new Date(staleAt.getTime() + 1_000),
                laneSeq: 2n,
              },
            ],
            tx,
            userId: allStampedConversation,
          });
          await seedProgressLaneItems({
            lane: "system",
            rows: [{
              consumedAt: new Date(now.getTime() - 10 * 60_000),
              createdAt: staleAt,
              laneSeq: 1n,
            }],
            tx,
            userId: stampedSystem,
          });
          await seedProgressLaneItems({
            lane: "conversation",
            rows: [{
              aiUsageDeniedAt: new Date(now.getTime() - 50 * 60_000),
              createdAt: staleAt,
              laneSeq: 1n,
            }],
            tx,
            userId: usageDeniedConversation,
          });
          await seedProgressLaneItems({
            lane: "conversation",
            rows: [{
              createdAt: new Date(
                now.getTime() - HOSTED_MAILBOX_RETENTION_MS - 1,
              ),
              laneSeq: 1n,
            }],
            tx,
            userId: expiredConversation,
          });

          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            excludedInactiveLaneCount: 0,
            excludedUsageBlockedConversationLaneCount: 1,
            oldestStalledAgeMs: 60 * 60_000,
            pendingItemCount: 2,
            scanTruncated: false,
            stalledConversationLaneCount: 1,
            stalledLaneCount: 2,
            stalledRuntimeCount: 2,
            stalledSystemLaneCount: 1,
          });

          proofCompleted = true;
          throw rollback;
        }, {
          maxWait: 10_000,
          timeout: 30_000,
        }).catch((error: unknown) => {
          if (error !== rollback) {
            throw error;
          }
        });
        expect(proofCompleted).toBe(true);
      } finally {
        await prisma.$disconnect();
      }
    }, 60_000);

    it("does not defer unhandled device items for unrelated workspace wakes", async () => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const rollback = new Error("Rollback scheduled device retry progress proof.");
      const prefix = `progress-device-retry-proof-${randomUUID()}`;
      const now = new Date("2026-08-10T16:00:00.000Z");
      const staleAt = new Date(now.getTime() - 60 * 60_000);
      const futureWakeAt = new Date(now.getTime() + 6 * 60 * 60_000);
      const overdueWakeAt = new Date(now.getTime() - 20 * 60_000);
      let proofCompleted = false;

      try {
        await prisma.$transaction(async (tx) => {
          const futureDeviceRetry = `${prefix}-future-device`;
          const overdueDeviceRetry = `${prefix}-overdue-device`;
          const earlierAssistantWake = `${prefix}-earlier-assistant`;
          const unrelatedSystemHead = `${prefix}-unrelated-system-head`;
          await tx.hostedMember.createMany({
            data: [
              futureDeviceRetry,
              overdueDeviceRetry,
              earlierAssistantWake,
              unrelatedSystemHead,
            ].map((id) => member(id, HostedBillingStatus.active)),
          });

          for (const userId of [
            futureDeviceRetry,
            overdueDeviceRetry,
            earlierAssistantWake,
          ]) {
            await seedProgressLane({
              createdAt: staleAt,
              lane: "system",
              tx,
              userId,
            });
          }
          await seedProgressLane({
            createdAt: staleAt,
            kind: "runtime.maintenance-requested",
            lane: "system",
            tx,
            userId: unrelatedSystemHead,
          });
          await tx.hostedWorkspace.createMany({
            data: [
              {
                nextWakeAt: futureWakeAt,
                nextWakeReason: "device-sync.reconcile",
                redactedStatusJson: {
                  hostedMailboxSystemImportedSeq: "1",
                },
                userId: futureDeviceRetry,
              },
              {
                nextWakeAt: overdueWakeAt,
                nextWakeReason: "device-sync.reconcile",
                redactedStatusJson: {
                  hostedMailboxSystemImportedSeq: "1",
                },
                userId: overdueDeviceRetry,
              },
              {
                nextWakeAt: futureWakeAt,
                nextWakeReason: "assistant",
                redactedStatusJson: {
                  hostedMailboxSystemImportedSeq: "1",
                },
                userId: earlierAssistantWake,
              },
              {
                nextWakeAt: futureWakeAt,
                nextWakeReason: "device-sync.reconcile",
                userId: unrelatedSystemHead,
              },
            ],
          });

          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            oldestStalledAgeMs: 60 * 60_000,
            pendingItemCount: 4,
            stalledLaneCount: 4,
            stalledRuntimeCount: 4,
            stalledSystemLaneCount: 4,
          });

          proofCompleted = true;
          throw rollback;
        }, {
          maxWait: 10_000,
          timeout: 30_000,
        }).catch((error: unknown) => {
          if (error !== rollback) {
            throw error;
          }
        });
        expect(proofCompleted).toBe(true);
      } finally {
        await prisma.$disconnect();
      }
    }, 60_000);

    it("keeps accepted-work age across checkpoint and scheduling changes", async () => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const rollback = new Error("Rollback overdue device retry progress proof.");
      const userId = `progress-overdue-device-proof-${randomUUID()}`;
      const now = new Date("2026-08-10T16:00:00.000Z");
      const scheduledWakeAt = new Date(now.getTime() - 20 * 60_000);
      let proofCompleted = false;

      try {
        await prisma.$transaction(async (tx) => {
          await tx.hostedMember.create({
            data: member(userId, HostedBillingStatus.active),
          });
          await seedProgressLane({
            createdAt: new Date(now.getTime() - 60 * 60_000),
            lane: "system",
            tx,
            userId,
          });
          await tx.hostedWorkspace.create({
            data: {
              nextWakeAt: scheduledWakeAt,
              nextWakeReason: "device-sync.reconcile",
              redactedStatusJson: {
                hostedMailboxSystemImportedSeq: "1",
              },
              userId,
            },
          });

          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            oldestStalledAgeMs: 60 * 60_000,
            pendingItemCount: 1,
            stalledLaneCount: 1,
            stalledRuntimeCount: 1,
            stalledSystemLaneCount: 1,
          });

          await tx.hostedWorkspace.update({
            where: { userId },
            data: {
              checkpointedAt: now,
              version: 9n,
              systemMailboxProgressGeneration: 8n,
              nextWakeAt: new Date(now.getTime() + 6 * 60 * 60_000),
              nextWakeReason: "assistant",
              nextDefaultProcessingWakeAt: new Date(now.getTime() + 60_000),
              nextDefaultProcessingWakeReason: "assistant",
            },
          });
          await expect(readHostedRuntimeProgressHealth({ now, prisma: tx }))
            .resolves.toMatchObject({
              oldestStalledAgeMs: 60 * 60_000,
              pendingItemCount: 1,
              stalledRuntimeCount: 1,
            });

          proofCompleted = true;
          throw rollback;
        }, {
          maxWait: 10_000,
          timeout: 30_000,
        }).catch((error: unknown) => {
          if (error !== rollback) {
            throw error;
          }
        });
        expect(proofCompleted).toBe(true);
      } finally {
        await prisma.$disconnect();
      }
    }, 60_000);

    it("does not let a workspace wake hide unimported system work", async () => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const rollback = new Error("Rollback uncovered system work progress proof.");
      const prefix = `progress-uncovered-system-proof-${randomUUID()}`;
      const unimportedHead = `${prefix}-head`;
      const unimportedSuffix = `${prefix}-suffix`;
      const now = new Date("2026-08-10T16:00:00.000Z");
      const staleHeadAt = new Date(now.getTime() - 60 * 60_000);
      const staleSuffixAt = new Date(now.getTime() - 30 * 60_000);
      const futureWakeAt = new Date(now.getTime() + 6 * 60 * 60_000);
      let proofCompleted = false;

      try {
        await prisma.$transaction(async (tx) => {
          await tx.hostedMember.createMany({
            data: [unimportedHead, unimportedSuffix].map((id) =>
              member(id, HostedBillingStatus.active)
            ),
          });
          await tx.hostedWorkspace.create({
            data: {
              nextWakeAt: futureWakeAt,
              nextWakeReason: "assistant",
              redactedStatusJson: {
                hostedMailboxSystemImportedSeq: "0",
              },
              userId: unimportedHead,
            },
          });
          await seedProgressLane({
            createdAt: staleHeadAt,
            lane: "system",
            tx,
            userId: unimportedHead,
          });
          await seedProgressLane({
            createdAt: staleHeadAt,
            lane: "system",
            tx,
            userId: unimportedSuffix,
          });
          await tx.hostedWorkspace.create({
            data: {
              nextWakeAt: futureWakeAt,
              nextWakeReason: "device-sync.reconcile",
              redactedStatusJson: {
                hostedMailboxSystemImportedSeq: "1",
              },
              userId: unimportedSuffix,
            },
          });
          await tx.hostedMailboxLaneCounter.update({
            data: { nextSeq: 3n },
            where: {
              userId_lane: {
                lane: "system",
                userId: unimportedSuffix,
              },
            },
          });
          await tx.hostedMailboxItem.create({
            data: {
              createdAt: staleSuffixAt,
              dedupeKey: `${unimportedSuffix}-system-dedupe-2`,
              id: `${unimportedSuffix}-system-item-2`,
              kind: "device-sync.wake",
              lane: "system",
              laneSeq: 2n,
              occurredAt: staleSuffixAt,
              payloadSchema: "murph.runtime-progress-proof.v1",
              userId: unimportedSuffix,
            },
          });

          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            oldestStalledAgeMs: 60 * 60_000,
            pendingItemCount: 3,
            stalledLaneCount: 2,
            stalledRuntimeCount: 2,
            stalledSystemLaneCount: 2,
          });

          await tx.hostedWorkspace.update({
            data: {
              redactedStatusJson: {
                hostedMailboxSystemImportedSeq: "1",
              },
            },
            where: { userId: unimportedHead },
          });
          await tx.hostedWorkspace.update({
            data: {
              redactedStatusJson: {
                hostedMailboxSystemImportedSeq: "2",
              },
            },
            where: { userId: unimportedSuffix },
          });

          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            oldestStalledAgeMs: 60 * 60_000,
            pendingItemCount: 3,
            stalledLaneCount: 2,
            stalledRuntimeCount: 2,
            stalledSystemLaneCount: 2,
          });

          await tx.hostedWorkspace.update({
            data: {
              redactedStatusJson: {
                hostedMailboxSystemImportedSeq: "9223372036854775808",
              },
            },
            where: { userId: unimportedSuffix },
          });

          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            oldestStalledAgeMs: 60 * 60_000,
            pendingItemCount: 3,
            stalledLaneCount: 2,
            stalledRuntimeCount: 2,
            stalledSystemLaneCount: 2,
          });

          // Receipt alone did not retire either obligation. Advance the
          // canonical handling floor and expose the successor's own clock.
          await tx.hostedMailboxLaneCounter.updateMany({
            where: { userId: { in: [unimportedHead, unimportedSuffix] }, lane: "system" },
            data: { consumedSeq: 1n },
          });
          await expect(readHostedRuntimeProgressHealth({ now, prisma: tx }))
            .resolves.toMatchObject({
              oldestStalledAgeMs: 30 * 60_000,
              pendingItemCount: 1,
              stalledSystemLaneCount: 1,
            });
          await tx.hostedMailboxLaneCounter.update({
            where: { userId_lane: { userId: unimportedSuffix, lane: "system" } },
            data: { consumedSeq: 2n },
          });
          // A retained device deadline may remain after mailbox handling. This
          // observation establishes mailbox health, not device-job completion.
          await expect(readHostedRuntimeProgressHealth({ now, prisma: tx }))
            .resolves.toMatchObject({ anomalous: false, pendingItemCount: 0 });

          proofCompleted = true;
          throw rollback;
        }, {
          maxWait: 10_000,
          timeout: 30_000,
        }).catch((error: unknown) => {
          if (error !== rollback) {
            throw error;
          }
        });
        expect(proofCompleted).toBe(true);
      } finally {
        await prisma.$disconnect();
      }
    }, 60_000);

    it("keeps handling age independent of imported frontiers and fresh suffixes", async () => {
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const rollback = new Error("Rollback device retry clock boundary proof.");
      const prefix = `progress-device-clock-proof-${randomUUID()}`;
      const freshHead = `${prefix}-fresh-head`;
      const freshSuffix = `${prefix}-fresh-suffix`;
      const impossibleFrontier = `${prefix}-impossible-frontier`;
      const now = new Date("2026-08-10T16:00:00.000Z");
      const staleAt = new Date(now.getTime() - 60 * 60_000);
      const freshSuffixAt = new Date(now.getTime() - 5 * 60_000);
      const oldWakeAt = new Date(now.getTime() - 60 * 60_000);
      const futureWakeAt = new Date(now.getTime() + 6 * 60 * 60_000);
      let proofCompleted = false;

      try {
        await prisma.$transaction(async (tx) => {
          await tx.hostedMember.createMany({
            data: [freshHead, freshSuffix, impossibleFrontier].map((id) =>
              member(id, HostedBillingStatus.active)
            ),
          });
          await seedProgressLane({
            createdAt: staleAt,
            lane: "system",
            tx,
            userId: impossibleFrontier,
          });
          await tx.hostedWorkspace.createMany({
            data: [
              {
                nextWakeAt: oldWakeAt,
                nextWakeReason: "device-sync.reconcile",
                redactedStatusJson: {
                  hostedMailboxSystemImportedSeq: "1",
                },
                userId: freshHead,
              },
              {
                nextWakeAt: futureWakeAt,
                nextWakeReason: "device-sync.reconcile",
                redactedStatusJson: {
                  hostedMailboxSystemImportedSeq: "1",
                },
                userId: freshSuffix,
              },
              {
                nextWakeAt: futureWakeAt,
                nextWakeReason: "device-sync.reconcile",
                redactedStatusJson: {
                  hostedMailboxSystemImportedSeq: "2",
                },
                userId: impossibleFrontier,
              },
            ],
          });

          // Isolate imported=2 above the durable high water of 1 before
          // adding the fresh-head/suffix characterization lanes.
          await expect(readHostedRuntimeProgressHealth({ now, prisma: tx }))
            .resolves.toMatchObject({
              stalledSystemLaneCount: 1,
              systemDiagnostics: {
                fullyImportedLaneCount: 0,
                importedUnhandledItemCount: 0,
                partiallyImportedLaneCount: 0,
                unimportedHeadLaneCount: 0,
                unknownImportLaneCount: 1,
              },
            });

          await seedProgressLane({
            createdAt: now,
            lane: "system",
            tx,
            userId: freshHead,
          });
          await seedProgressLaneItems({
            lane: "system",
            rows: [
              { createdAt: staleAt, laneSeq: 1n },
              { createdAt: freshSuffixAt, laneSeq: 2n },
            ],
            tx,
            userId: freshSuffix,
          });

          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            oldestStalledAgeMs: 60 * 60_000,
            pendingItemCount: 3,
            stalledLaneCount: 2,
            stalledRuntimeCount: 2,
            stalledSystemLaneCount: 2,
          });

          await tx.hostedWorkspace.update({
            data: {
              redactedStatusJson: {
                hostedMailboxSystemImportedSeq: "1",
              },
            },
            where: { userId: impossibleFrontier },
          });
          await expect(readHostedRuntimeProgressHealth({
            now,
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            oldestStalledAgeMs: 60 * 60_000,
            pendingItemCount: 3,
            stalledLaneCount: 2,
            stalledRuntimeCount: 2,
            stalledSystemLaneCount: 2,
            systemDiagnostics: {
              fullyImportedLaneCount: 1,
              importedUnhandledItemCount: 2,
              partiallyImportedLaneCount: 1,
              unimportedHeadLaneCount: 0,
              unknownImportLaneCount: 0,
            },
          });

          await expect(readHostedRuntimeProgressHealth({
            now: new Date(now.getTime() + 10 * 60_000),
            prisma: tx,
          })).resolves.toMatchObject({
            anomalous: true,
            oldestStalledAgeMs: 70 * 60_000,
            pendingItemCount: 3,
            stalledLaneCount: 2,
            stalledRuntimeCount: 2,
            stalledSystemLaneCount: 2,
          });

          proofCompleted = true;
          throw rollback;
        }, {
          maxWait: 10_000,
          timeout: 30_000,
        }).catch((error: unknown) => {
          if (error !== rollback) {
            throw error;
          }
        });
        expect(proofCompleted).toBe(true);
      } finally {
        await prisma.$disconnect();
      }
    }, 60_000);
  },
);

function member(id: string, billingStatus: HostedBillingStatus) {
  return { billingStatus, id };
}

function revokedConsent(memberId: string, now: Date) {
  return {
    documentVersionsJson: {},
    grantedAt: new Date(now.getTime() - 1),
    memberId,
    revokedAt: now,
    scope: "launch.health-data",
    source: "runtime-progress-proof",
    status: "revoked",
  };
}

async function seedProgressLane(input: {
  aiUsageDeniedAt?: Date;
  consumedAt?: Date;
  createdAt: Date;
  kind?: string;
  lane: "conversation" | "system";
  tx: Prisma.TransactionClient;
  userId: string;
}): Promise<void> {
  await seedProgressLaneItems({
    lane: input.lane,
    rows: [{
      aiUsageDeniedAt: input.aiUsageDeniedAt,
      consumedAt: input.consumedAt,
      createdAt: input.createdAt,
      kind: input.kind,
      laneSeq: 1n,
    }],
    tx: input.tx,
    userId: input.userId,
  });
}

async function seedProgressLaneItems(input: {
  lane: "conversation" | "system";
  rows: readonly {
    aiUsageDeniedAt?: Date;
    consumedAt?: Date;
    createdAt: Date;
    dedupeKey?: string;
    kind?: string;
    laneSeq: bigint;
  }[];
  tx: Prisma.TransactionClient;
  userId: string;
}): Promise<void> {
  const highestLaneSeq = input.rows.reduce(
    (highest, row) => row.laneSeq > highest ? row.laneSeq : highest,
    0n,
  );
  await input.tx.hostedMailboxLaneCounter.create({
    data: {
      consumedSeq: 0n,
      lane: input.lane,
      nextSeq: highestLaneSeq + 1n,
      userId: input.userId,
    },
  });
  await input.tx.hostedMailboxItem.createMany({
    data: input.rows.map((row) => ({
      ...(row.aiUsageDeniedAt === undefined
        ? {}
        : { aiUsageDeniedAt: row.aiUsageDeniedAt }),
      ...(row.consumedAt === undefined
        ? {}
        : { consumedAt: row.consumedAt }),
      createdAt: row.createdAt,
      dedupeKey: row.dedupeKey
        ?? `${input.userId}-${input.lane}-dedupe-${row.laneSeq}`,
      id: `${input.userId}-${input.lane}-item-${row.laneSeq}`,
      kind: row.kind ?? (input.lane === "conversation"
        ? "conversation.message"
        : "device-sync.wake"),
      lane: input.lane,
      laneSeq: row.laneSeq,
      occurredAt: row.createdAt,
      payloadSchema: "murph.runtime-progress-proof.v1",
      userId: input.userId,
    })),
  });
}

async function seedProgressTrace(input: {
  assistantInputStagedAt?: Date;
  deliveryAcceptedAt?: Date;
  providerStartAt?: Date;
  tx: Prisma.TransactionClient;
  userId: string;
}): Promise<void> {
  const evidenceAt = input.assistantInputStagedAt
    ?? input.providerStartAt
    ?? input.deliveryAcceptedAt;
  if (!evidenceAt) {
    throw new Error("A runtime progress trace requires execution evidence.");
  }
  const deliveryId = input.deliveryAcceptedAt
    ? `${input.userId}-delivery`
    : undefined;
  if (deliveryId && input.deliveryAcceptedAt) {
    await input.tx.hostedLinqDelivery.create({
      data: {
        acceptedAt: input.deliveryAcceptedAt,
        attemptedAt: input.deliveryAcceptedAt,
        id: deliveryId,
        source: "runtime-progress-proof",
        status: "accepted",
      },
    });
  }
  await input.tx.hostedIngressLatencyTrace.create({
    data: {
      acceptedAt: new Date(evidenceAt.getTime() - 1),
      assistantInputStagedAt: input.assistantInputStagedAt,
      id: `${input.userId}-trace`,
      linqDeliveryId: deliveryId,
      mailboxItemId: `${input.userId}-conversation-item-1`,
      mailboxLane: "conversation",
      mailboxLaneSeq: 1n,
      providerStartAt: input.providerStartAt,
      source: "linq",
      userId: input.userId,
    },
  });
}

async function seedExcludedCapRows(input: {
  now: Date;
  prefix: string;
  tx: Prisma.TransactionClient;
}): Promise<void> {
  const createdAt = new Date(input.now.getTime() - 2 * 60 * 60_000);
  const futureWakeAt = new Date(input.now.getTime() + 6 * 60 * 60_000);
  const tailActiveMember = `${input.prefix}-cap-tail-active`;
  await input.tx.hostedMember.create({
    data: member(tailActiveMember, HostedBillingStatus.active),
  });
  await seedProgressLane({
    createdAt: new Date(input.now.getTime() - 30 * 60_000),
    lane: "system",
    tx: input.tx,
    userId: tailActiveMember,
  });
  await input.tx.$executeRaw(Prisma.sql`
    INSERT INTO hosted_member (
      id,
      billing_status,
      created_at,
      updated_at
    )
    SELECT
      ${input.prefix} || '-cap-inactive-' || ordinal,
      'not_started',
      ${createdAt},
      ${createdAt}
    FROM generate_series(1, 20001) AS ordinal
  `);
  // Bulk parent rows are uncommitted, so autovacuum cannot refresh their
  // statistics before the child inserts perform 20,001 foreign-key checks.
  await input.tx.$executeRaw(Prisma.sql`ANALYZE hosted_member`);
  await input.tx.$executeRaw(Prisma.sql`
    INSERT INTO hosted_mailbox_lane_counter (
      user_id,
      lane,
      next_seq,
      consumed_seq,
      updated_at
    )
    SELECT
      ${input.prefix} || '-cap-inactive-' || ordinal,
      'system',
      3,
      0,
      ${createdAt}
    FROM generate_series(1, 20001) AS ordinal
  `);
  await input.tx.$executeRaw(Prisma.sql`
    INSERT INTO hosted_workspace (
      user_id,
      next_wake_at,
      next_wake_reason,
      redacted_status_json,
      created_at,
      updated_at
    )
    SELECT
      ${input.prefix} || '-cap-inactive-' || ordinal,
      ${futureWakeAt},
      'device-sync.reconcile',
      '{"hostedMailboxSystemImportedSeq":"1"}'::jsonb,
      ${createdAt},
      ${createdAt}
    FROM generate_series(1, 20001) AS ordinal
  `);
  await input.tx.$executeRaw(Prisma.sql`
    INSERT INTO hosted_mailbox_item (
      id,
      user_id,
      lane,
      lane_seq,
      dedupe_key,
      kind,
      occurred_at,
      payload_schema,
      created_at,
      updated_at
    )
    SELECT
      ${input.prefix} || '-cap-item-' || ordinal,
      ${input.prefix} || '-cap-inactive-' || ordinal,
      'system',
      1,
      'runtime-progress-cap-proof',
      'device-sync.wake',
      ${createdAt},
      'murph.runtime-progress-proof.v1',
      ${createdAt},
      ${createdAt}
    FROM generate_series(1, 20001) AS ordinal
  `);
  await input.tx.$executeRaw(Prisma.sql`
    INSERT INTO hosted_mailbox_item (
      id,
      user_id,
      lane,
      lane_seq,
      dedupe_key,
      kind,
      occurred_at,
      payload_schema,
      created_at,
      updated_at
    )
    SELECT
      ${input.prefix} || '-cap-suffix-' || ordinal,
      ${input.prefix} || '-cap-inactive-' || ordinal,
      'system',
      2,
      'runtime-progress-cap-suffix-proof',
      'device-sync.wake',
      ${createdAt},
      'murph.runtime-progress-proof.v1',
      ${createdAt},
      ${createdAt}
    FROM generate_series(1, 20001) AS ordinal
  `);
}

function isClearlyLocalPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["postgres:", "postgresql:"].includes(url.protocol)
      && ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  } catch {
    return false;
  }
}
