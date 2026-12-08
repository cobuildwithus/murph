import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import { AppleHealthClinicalBatchError, parseAppleHealthClinicalBatch } from "@murphai/clinical-records/apple-health";
import { hostedAppleClinicalObjectKey } from "@murphai/hosted-execution/storage-paths";
import { appleClinicalOutcomeSchema } from "@murphai/hosted-execution/clinical-records";
import { Prisma, type AppleClinicalBatch } from "@prisma/client";
import { assertHostedNativeMemberAuthCurrentTx, type HostedNativeMemberAuth } from "../better-auth/native-auth";
import { readActiveHostedDomainRootEnvelopeOrThrow, unwrapHostedDomainRootForWebByRootKeyId } from "../hosted-crypto/domain-root-store";
import { readHostedExecutionControlClientIfConfigured } from "../hosted-execution/control";
import { appendHostedMailboxEnvelopeWithPreparedCryptoTx, runWithPreparedHostedMailboxItemAppendCrypto } from "../hosted-mailbox/store";
import { lockHostedMemberRow, HOSTED_ONBOARDING_TRANSACTION_OPTIONS } from "../hosted-onboarding/shared";
import { signalHostedMailboxAppendRuntime } from "../hosted-orchestration/signal-runtime";
import { getPrisma } from "../prisma";
import { assertAppleClinicalAuthority, lockAppleClinicalNativeAuthority, requireAppleClinicalRollout, staleAppleEnrollment } from "./apple-authority";
import { revokeAppleClinicalEnrollmentTx } from "./apple-revocation";
import { clinicalRecordsError } from "./errors";

export const DAY = 86_400_000;
const stageLifetime = 7 * DAY;

export function appleClinicalStorage() {
  const storage = readHostedExecutionControlClientIfConfigured();
  if (!storage) throw clinicalRecordsError({ code: "CLINICAL_STORAGE_UNAVAILABLE", httpStatus: 503,
    message: "Clinical storage is temporarily unavailable.", retryable: true });
  return storage;
}

export async function enrollAppleClinical(auth: HostedNativeMemberAuth) {
  const prisma = getPrisma();
  const memberId = auth.member.id;
  await assertAppleClinicalAuthority(prisma, memberId);
  requireAppleClinicalRollout();
  const root = await readActiveHostedDomainRootEnvelopeOrThrow({ userId: memberId, domain: "ingress", prisma });
  return prisma.$transaction(async tx => {
    await lockAppleClinicalNativeAuthority(tx, auth);
    return tx.appleClinicalEnrollment.upsert({ where: { memberId }, update: {},
      create: { memberId, enrollmentId: randomUUID(), digestKeyId: root.rootKeyId }, select: { enrollmentId: true } });
  });
}

export async function disableAppleClinical(auth: HostedNativeMemberAuth, enrollmentId: string) {
  const prisma = getPrisma();
  const memberId = auth.member.id;
  await prisma.$transaction(async tx => {
    await lockHostedMemberRow(tx, memberId);
    await assertHostedNativeMemberAuthCurrentTx(auth, tx);
    const current = await tx.appleClinicalEnrollment.findUnique({ where: { memberId } });
    if (!current) return;
    if (current.enrollmentId !== enrollmentId) throw staleAppleEnrollment();
    await revokeAppleClinicalEnrollmentTx(tx, memberId, new Date());
  });
  await purgeRevokedAppleStages(memberId);
}

export async function purgeRevokedAppleStages(memberId: string, prisma = getPrisma()) {
  const rows = await prisma.appleClinicalBatch.findMany({ where: { memberId, status: "revoked", stageId: { not: null } },
    take: 16, select: { memberId: true, batchId: true, stageId: true } });
  for (const row of rows) await clearOwnedAppleStage(row, prisma);
}

export async function clearOwnedAppleStage(row: Pick<AppleClinicalBatch, "batchId" | "memberId" | "stageId">, prisma = getPrisma()) {
  const { memberId, stageId, batchId } = row;
  if (!stageId) return;
  try {
    await appleClinicalStorage().deleteClinicalBatch(memberId, stageId);
    await prisma.appleClinicalBatch.updateMany({ where: { memberId, batchId, stageId }, data: { stageId: null } });
  } catch {
    // The database retains the exact cleanup key for retry. R2 also bounds unclaimed attempts.
  }
}

export function clinicalDigest(key: Uint8Array, purpose: "batch" | "chart", enrollmentId: string, bytes: Uint8Array | string) {
  return createHmac("sha256", key).update(`apple-clinical-v1\0${purpose}\0${enrollmentId}\0`).update(bytes).digest("hex");
}

export async function readAppleDigestKey(userId: string, rootKeyId: string) {
  return (await unwrapHostedDomainRootForWebByRootKeyId({ userId, domain: "ingress", rootKeyId })).rootKey;
}

function receipt(row: AppleClinicalBatch) {
  const batchId = row.batchId;
  if (row.status === "expired" || (row.status === "queued" && row.expiresAt <= new Date())) {
    return { batchId, status: "failed" as const, code: "BATCH_EXPIRED" };
  }
  if (row.status === "queued") return { batchId, status: "queued" as const };
  return { batchId, ...appleClinicalOutcomeSchema.parse(row.outcome) };
}

export async function getAppleClinicalReceipt(auth: HostedNativeMemberAuth, batchId: string) {
  return getPrisma().$transaction(async tx => {
    await lockAppleClinicalNativeAuthority(tx, auth);
    const memberId = auth.member.id;
    const enrollment = await tx.appleClinicalEnrollment.findUnique({ where: { memberId }, select: { enrollmentId: true } });
    const row = enrollment && await tx.appleClinicalBatch.findUnique({ where: { memberId_batchId: { memberId, batchId } } });
    if (!row || row.enrollmentId !== enrollment.enrollmentId || row.status === "revoked") throw clinicalRecordsError({
      code: "BATCH_NOT_FOUND", httpStatus: 404, message: "Clinical batch was not found." });
    return receipt(row);
  });
}

function pendingLimit() {
  return clinicalRecordsError({ code: "CLINICAL_PENDING_LIMIT", httpStatus: 429,
    message: "Wait for pending clinical uploads before retrying.", retryable: true });
}

function parseUpload(bytes: Uint8Array) {
  try {
    return parseAppleHealthClinicalBatch(bytes);
  } catch (error) {
    if (!(error instanceof AppleHealthClinicalBatchError)) throw error;
    throw clinicalRecordsError({ code: error.code, httpStatus: error.code === "INVALID_BATCH" ? 400 : 413,
      message: "Clinical batch is invalid or exceeds the upload limit." });
  }
}

function existingAdmission(row: AppleClinicalBatch | null, digest: string, enrollmentId: string) {
  if (!row) return null;
  if (row.enrollmentId !== enrollmentId || row.digest !== digest) throw clinicalRecordsError({
    code: "BATCH_CONTENT_CONFLICT", httpStatus: 409, message: "This batch ID was used for different content." });
  if (row.status === "expired" || (row.status === "queued" && row.expiresAt <= new Date())) return null;
  return row;
}

async function signalReceipt(row: AppleClinicalBatch) {
  if (row.status === "queued") await signalHostedMailboxAppendRuntime({ expectedUserId: row.memberId, mailboxItemId: row.mailboxItemId });
  return receipt(row);
}

export async function admitAppleClinicalBatch(auth: HostedNativeMemberAuth, bytes: Uint8Array) {
  const prisma = getPrisma();
  const memberId = auth.member.id;
  const parsed = parseUpload(bytes);
  const { batchId, enrollmentId } = parsed;
  const where = { memberId_batchId: { memberId, batchId } };
  const lockedEnrollment = async (tx: Prisma.TransactionClient) => {
    await lockAppleClinicalNativeAuthority(tx, auth);
    const current = await tx.appleClinicalEnrollment.findUnique({ where: { memberId } });
    if (!current || current.enrollmentId !== enrollmentId) throw staleAppleEnrollment();
    return current;
  };
  const enrollment = await prisma.$transaction(lockedEnrollment);
  const key = await readAppleDigestKey(memberId, enrollment.digestKeyId);
  const digest = clinicalDigest(key, "batch", enrollmentId, bytes);
  const chartKey = parsed.chart && parsed.resources.length ? clinicalDigest(key, "chart", enrollmentId,
    JSON.stringify([parsed.chart.sourceBundleHash, parsed.chart.patientIdHash])) : null;
  const replay = existingAdmission(await prisma.appleClinicalBatch.findUnique({ where }), digest, enrollmentId);
  if (replay) {
    const current = await prisma.$transaction(async tx => {
      await lockedEnrollment(tx);
      return existingAdmission(await tx.appleClinicalBatch.findUnique({ where }), digest, enrollmentId);
    });
    if (current) return signalReceipt(current);
  }
  requireAppleClinicalRollout();
  const storage = appleClinicalStorage();
  const stageId = randomUUID().replaceAll("-", "");
  const uploadId = await storage.beginClinicalBatch(memberId, stageId);
  const objectKey = hostedAppleClinicalObjectKey(memberId, stageId);
  const writeId = `apple-clinical:${stageId}`;
  const drain = { userId: memberId, writeId };
  try {
    // An incomplete multipart upload cannot publish without this reservation.
    // The existing FK-free drain lets account erasure abort even an ambiguous PUT.
    await prisma.$transaction(async tx => {
      await lockedEnrollment(tx);
      const now = new Date();
      const queued = await tx.appleClinicalBatch.count({ where: { memberId, status: "queued", expiresAt: { gt: now } } });
      const staging = await tx.hostedRuntimePutDrain.count({ where: { userId: memberId, kind: "apple_clinical", completedAt: null } });
      if (queued + staging >= 16) throw pendingLimit();
      await tx.hostedRuntimePutDrain.create({ data: { ...drain, kind: "apple_clinical", generation: 0n, attemptId: stageId,
        admittedAt: now, objectKey, uploadId, reconcileAfter: new Date(now.getTime() + 5 * 60_000) } });
    });
    await storage.stageClinicalBatch(memberId, stageId, uploadId, bytes);
  } catch (error) {
    try {
      await storage.purgeRuntimeResource({ userId: memberId, resource: { kind: "multipart", objectKey, uploadId } });
      await prisma.hostedRuntimePutDrain.deleteMany({ where: drain });
      await storage.deleteClinicalBatch(memberId, stageId);
    } catch { /* The durable upload recovery owner retries an ambiguous abort. */ }
    throw error;
  }
  const eventId = randomUUID();
  let row: AppleClinicalBatch;
  try {
    row = await runWithPreparedHostedMailboxItemAppendCrypto({ prisma, userId: memberId,
      append: prepared => prisma.$transaction(async tx => {
        await lockedEnrollment(tx);
        await tx.hostedRuntimePutDrain.deleteMany({ where: drain });
        const previous = await tx.appleClinicalBatch.findUnique({ where });
        const duplicate = existingAdmission(previous, digest, enrollmentId);
        if (duplicate) return duplicate;
        const now = new Date();
        const pending = await tx.appleClinicalBatch.aggregate({ where: { memberId, status: "queued", expiresAt: { gt: now } },
          _count: true, _sum: { byteLength: true } });
        if (pending._count >= 16 || (pending._sum.byteLength ?? 0) + bytes.byteLength > 16 * 1_048_576) {
          throw pendingLimit();
        }
        const expiresAt = new Date(now.getTime() + stageLifetime);
        await appendHostedMailboxEnvelopeWithPreparedCryptoTx({ tx, prepared, expiresAt, itemId: eventId,
          envelope: { kind: "clinical-records.apple-batch", userId: memberId, occurredAt: now.toISOString(), batchId, enrollmentId, eventId } });
        await tx.appleClinicalEnrollment.update({ where: { memberId }, data: { lastActivityAt: now } });
        const data = { stageId, mailboxItemId: eventId, expiresAt, status: "queued", outcome: Prisma.DbNull, readWorkspaceVersion: null };
        return tx.appleClinicalBatch.upsert({ where, create: { ...data, memberId, enrollmentId, batchId, byteLength: bytes.byteLength,
          digest, chartKey, acceptedAt: now }, update: data });
      }, HOSTED_ONBOARDING_TRANSACTION_OPTIONS) });
  } catch (error) {
    // A lost COMMIT reply may still own this object. Serialize the ownership check
    // with admission before deleting. Ambiguous storage lives only to its R2 expiry.
    try {
      const owned = await prisma.$transaction(async tx => {
        await lockHostedMemberRow(tx, memberId);
        await tx.hostedRuntimePutDrain.deleteMany({ where: drain });
        return (await tx.appleClinicalBatch.findUnique({ where, select: { stageId: true } }))?.stageId === stageId;
      });
      if (!owned) await storage.deleteClinicalBatch(memberId, stageId);
    } catch { /* R2 lifecycle owns the abandoned attempt. */ }
    throw error;
  }
  if (row.stageId !== stageId) {
    try { await storage.deleteClinicalBatch(memberId, stageId); } catch { /* R2 lifecycle retries cleanup. */ }
  }
  return signalReceipt(row);
}
