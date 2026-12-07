import "server-only";

import { createHash } from "node:crypto";

import type { Prisma } from "@prisma/client";

import { assertHostedNativeMemberAuthCurrentTx, type HostedNativeMemberAuth } from "../better-auth/native-auth";
import { assertActiveHostedMemberAccessAllowed } from "../hosted-onboarding/member-access";
import { lockHostedMemberRow, lockHostedMemberSponsoredAccessRows } from "../hosted-onboarding/shared";
import { assertHostedHistoricalLaunchConsentGranted } from "../legal/consent";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** A foreground upload rechecks the session, access and consent under the member lock. */
export async function assertCurrentCompanionUploadAuthorityTx(input: {
  auth: HostedNativeMemberAuth;
  prisma: Prisma.TransactionClient;
}): Promise<void> {
  const memberId = input.auth.member.id;
  await assertHostedNativeMemberAuthCurrentTx(input.auth, input.prisma);
  await lockHostedMemberRow(input.prisma, memberId);
  await lockHostedMemberSponsoredAccessRows(input.prisma, memberId);
  await assertActiveHostedMemberAccessAllowed({ memberId, prisma: input.prisma });
  await assertHostedHistoricalLaunchConsentGranted({ memberId, prisma: input.prisma });
}

/** A member-bound capture id from the app's UUID `Idempotency-Key`, or null when malformed. */
export function readCompanionUploadCaptureId(input: {
  memberId: string;
  namespace: string;
  request: Request;
}): { captureId: string; idempotencyKey: string } | null {
  const idempotencyKey = input.request.headers.get("idempotency-key")?.trim().toLowerCase() ?? "";
  if (!UUID_PATTERN.test(idempotencyKey)) {
    return null;
  }
  const captureId = createHash("sha256")
    .update(`murph:${input.namespace}:v1\0`)
    .update(input.memberId)
    .update("\0")
    .update(idempotencyKey)
    .digest("hex");
  return { captureId, idempotencyKey };
}
