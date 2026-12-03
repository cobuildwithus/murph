import "server-only";

import type { PrismaClient } from "@prisma/client";
import { readApprovalPasskeyState, type ApprovalPasskeyState } from "./passkey-store";
import type { HostedSecureApprovalStatus } from "./shared";
import { isApprovedApprovalPasskey, isRetiredRsaApprovalPasskey } from "./webauthn";

export function approvalPasskeyStatus(state: ApprovalPasskeyState): HostedSecureApprovalStatus {
  if (state.credentials.some(isApprovedApprovalPasskey)) return { status: "configured", method: "passkey" };
  if (state.encrypted === null) return { status: "not_configured", method: "initial" };
  if (state.credentials.length > 0 && state.credentials.every(isRetiredRsaApprovalPasskey)) {
    return { status: "not_configured", method: state.recoveryHashEncrypted === null ? "initial" : "recovery" };
  }
  return { status: "unavailable" };
}

export async function readHostedSecureApprovalStatus(input: {
  memberId: string;
  prisma: PrismaClient;
}): Promise<HostedSecureApprovalStatus> {
  try {
    return approvalPasskeyStatus(await readApprovalPasskeyState(input));
  } catch {
    return { status: "unavailable" };
  }
}
