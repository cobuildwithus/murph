import "server-only";
import type { Prisma } from "@prisma/client";
import { lockHostedRuntimeOwnerRowTx, retireHostedRuntimeTx } from "../hosted-execution/runtime-owner-tx";

// Caller holds the member lock. Retire an attempt that has received this generation's
// plaintext before it can publish another checkpoint. Queued wakes become inert.
export async function revokeAppleClinicalEnrollmentTx(tx: Prisma.TransactionClient, memberId: string, now: Date) {
  const enrollment = await tx.appleClinicalEnrollment.findUnique({ where: { memberId }, select: { enrollmentId: true } });
  if (!enrollment) return;
  const owner = await lockHostedRuntimeOwnerRowTx(tx, memberId);
  if (owner?.appleClinicalEnrollmentId === enrollment.enrollmentId && owner.attemptId) {
    await retireHostedRuntimeTx(tx, { identity: { userId: memberId, attemptId: owner.attemptId, generation: owner.generation.toString() } });
  }
  await tx.appleClinicalBatch.updateMany({ where: { memberId, enrollmentId: enrollment.enrollmentId, status: "queued" },
    data: { status: "revoked", expiresAt: new Date(now.getTime() + 8 * 86_400_000) } });
  // Expire undelivered encrypted pointers through the mailbox's tombstone owner.
  await tx.hostedMailboxItem.updateMany({ where: { userId: memberId, kind: "clinical-records.apple-batch", consumedAt: null,
    contentRetiredAt: null, expiresAt: { gt: now } }, data: { expiresAt: now } });
  await tx.appleClinicalEnrollment.delete({ where: { memberId } });
}
