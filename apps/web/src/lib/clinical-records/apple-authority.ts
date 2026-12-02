import "server-only";
import type { Prisma } from "@prisma/client";
import { assertHostedNativeMemberAuthCurrentTx, type HostedNativeMemberAuth } from "../better-auth/native-auth";
import { activeHostedPersonAccessWhere } from "../hosted-onboarding/member-access";
import { lockHostedMemberRow } from "../hosted-onboarding/shared";
import { assertHostedLaunchRequiredConsentGranted } from "../legal/consent";
import { clinicalRecordsError } from "./errors";
import { assertClinicalProcessorAdmission } from "./processor-registry";

export function staleAppleEnrollment() {
  return clinicalRecordsError({ code: "STALE_ENROLLMENT", httpStatus: 409, message: "This Apple Health enrollment is no longer active." });
}

export function requireAppleClinicalRollout() {
  if (process.env.MURPH_APPLE_CLINICAL_UPLOAD_ENABLED !== "1") {
    throw clinicalRecordsError({ code: "APPLE_CLINICAL_INTAKE_UNAVAILABLE", httpStatus: 503,
      message: "Apple Health medical record intake is unavailable.", retryable: true });
  }
}

export async function assertAppleClinicalAuthority(tx: Prisma.TransactionClient, memberId: string) {
  const member = await tx.hostedMember.findFirst({ where: { id: memberId, ...activeHostedPersonAccessWhere(),
    accountDeletionRequest: null }, select: { id: true } });
  if (!member) throw clinicalRecordsError({ code: "CLINICAL_RECORD_MEMBER_UNAVAILABLE", httpStatus: 403,
    message: "This account cannot receive medical records." });
  await assertHostedLaunchRequiredConsentGranted({ memberId, prisma: tx });
  await assertClinicalProcessorAdmission(memberId, tx);
}

export async function lockAppleClinicalNativeAuthority(tx: Prisma.TransactionClient, auth: HostedNativeMemberAuth) {
  await lockHostedMemberRow(tx, auth.member.id);
  await assertHostedNativeMemberAuthCurrentTx(auth, tx);
  await assertAppleClinicalAuthority(tx, auth.member.id);
}

// Check the same enrollment under the member lock that publishes a snapshot or replica.
export async function assertAppleClinicalPublicationTx(tx: Prisma.TransactionClient, memberId: string, enrollmentId: string) {
  const enrollment = await tx.appleClinicalEnrollment.findUnique({ where: { memberId }, select: { enrollmentId: true } });
  if (enrollment?.enrollmentId !== enrollmentId) throw staleAppleEnrollment();
  await assertAppleClinicalAuthority(tx, memberId);
}
