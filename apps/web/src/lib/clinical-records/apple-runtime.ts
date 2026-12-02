import "server-only";
import { createHash } from "node:crypto";
import type { AppleClinicalAck, AppleClinicalRead, AppleClinicalReadResponse } from "@murphai/hosted-execution/clinical-records";
import type { Prisma } from "@prisma/client";
import { requireHostedRuntimeCallbackTx, type HostedRuntimeIdentity } from "../hosted-execution/runtime-owner";
import { getPrisma } from "../prisma";
import { assertAppleClinicalAuthority } from "./apple-authority";
import { appleClinicalStorage, clearOwnedAppleStage, clinicalDigest, DAY, readAppleDigestKey } from "./apple-batches";
import { clinicalRecordsError } from "./errors";

type Fence = HostedRuntimeIdentity & { workspaceVersion: string };
type Pointer = Pick<AppleClinicalRead, "batchId" | "enrollmentId" | "eventId">;

async function currentBatchTx(tx: Prisma.TransactionClient, fence: Fence, pointer: Pointer) {
  const memberId = fence.userId;
  const owner = await requireHostedRuntimeCallbackTx(tx, memberId, fence);
  const workspace = await tx.hostedWorkspace.findUnique({ where: { userId: memberId }, select: { version: true } });
  if (workspace?.version.toString() !== fence.workspaceVersion) throw clinicalRecordsError({ code: "STALE_RUNTIME_FENCE",
    httpStatus: 409, message: "Clinical batch requires the current workspace.", retryable: true });
  const enrollment = await tx.appleClinicalEnrollment.findUnique({ where: { memberId } });
  if (enrollment?.enrollmentId !== pointer.enrollmentId) return null;
  const row = await tx.appleClinicalBatch.findUnique({ where: { memberId_batchId: { memberId, batchId: pointer.batchId } } });
  if (row?.mailboxItemId !== pointer.eventId || row.enrollmentId !== enrollment.enrollmentId || row.status !== "queued") return null;
  await assertAppleClinicalAuthority(tx, memberId);
  return { enrollment, owner, row };
}

export async function readRuntimeAppleBatch(fence: Fence, request: AppleClinicalRead): Promise<AppleClinicalReadResponse> {
  const prisma = getPrisma();
  const memberId = fence.userId;
  const lookup = async (tx: Prisma.TransactionClient) => {
    const current = await currentBatchTx(tx, fence, request);
    return current && current.row.expiresAt > new Date() ? current : null;
  };
  const current = await prisma.$transaction(async tx => {
    const active = await lookup(tx);
    if (active && request.includeBody) {
      if (active.owner.appleClinicalEnrollmentId !== request.enrollmentId) {
        await tx.hostedRuntimeOwner.update({ where: { userId: memberId }, data: { appleClinicalEnrollmentId: request.enrollmentId } });
      }
      await tx.appleClinicalBatch.update({ where: { memberId_batchId: { memberId, batchId: request.batchId } },
        data: { readWorkspaceVersion: BigInt(fence.workspaceVersion) } });
    }
    return active;
  });
  if (!current) return { state: "gone" };
  if (!request.includeBody) return { state: "current" };
  if (!current.row.stageId) throw new Error("Clinical batch stage metadata is missing.");
  const body = await appleClinicalStorage().readClinicalBatch(memberId, current.row.stageId);
  if (body === null) {
    await prisma.appleClinicalBatch.updateMany({ where: { memberId, batchId: request.batchId, status: "queued",
      stageId: current.row.stageId }, data: { status: "expired", stageId: null, expiresAt: new Date(Date.now() + 30 * DAY) } });
    return { state: "gone" };
  }
  const bytes = Buffer.from(body, "base64");
  const key = await readAppleDigestKey(memberId, current.enrollment.digestKeyId);
  if (bytes.length !== current.row.byteLength || clinicalDigest(key, "batch", request.enrollmentId, bytes) !== current.row.digest) {
    throw new Error("Clinical batch staging integrity check failed.");
  }
  if (!await prisma.$transaction(lookup)) return { state: "gone" };
  return { state: "staged", acceptedAt: current.row.acceptedAt.toISOString(), body,
    sha256: createHash("sha256").update(bytes).digest("hex") };
}

export async function ackRuntimeAppleBatch(fence: Fence, request: AppleClinicalAck) {
  const memberId = fence.userId;
  const { batchId, enrollmentId, outcome } = request;
  const row = await getPrisma().$transaction(async tx => {
    const current = await currentBatchTx(tx, fence, request);
    if (!current) return null;
    if (current.row.readWorkspaceVersion === null || current.row.readWorkspaceVersion >= BigInt(fence.workspaceVersion)) {
      throw clinicalRecordsError({ code: "CLINICAL_CHECKPOINT_REQUIRED", httpStatus: 409,
        message: "The clinical import must be checkpointed first.", retryable: true });
    }
    const now = new Date();
    if (outcome.status === "complete" && current.row.chartKey && outcome.r4 > 0) {
      const chart = { enrollmentId, chartKey: current.row.chartKey };
      await tx.appleClinicalChart.upsert({ where: { enrollmentId_chartKey: chart }, create: chart, update: {} });
    }
    const state = outcome.status === "failed" ? "could_not_add"
      : outcome.dstu2 || outcome.unknownRelease || outcome.reviewed ? "ready_partial"
      : outcome.created || outcome.superseded || outcome.retracted ? "ready" : "nothing_new";
    await tx.appleClinicalEnrollment.update({ where: { memberId }, data: { lastActivityAt: now, lastCheckedAt: now,
      lastState: state, lastAddedCount: outcome.status === "complete" ? outcome.created : null } });
    return tx.appleClinicalBatch.update({ where: { memberId_batchId: { memberId, batchId } },
      data: { status: outcome.status, outcome, expiresAt: new Date(now.getTime() + 30 * DAY) } });
  });
  if (row) await clearOwnedAppleStage(row);
  return { ok: true };
}
