import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";
import {
  hasHostedFamilySponsoredPlan,
  readHostedAiUsageGate,
  type HostedAiUsageGateDecisionWithSource,
} from "../hosted-execution/usage-allowance";
import { getPrisma } from "../prisma";
import { hasHostedMemberOwnPaidBilling } from "./entitlement";

export type HostedPaidCapabilityAccessReason =
  | "allowed"
  | "subscription_required"
  | "usage_unavailable";

export type HostedPaidCapabilityAccessResult =
  | {
      allowed: true;
      gate: HostedAiUsageGateDecisionWithSource;
      reason: "allowed";
    }
  | {
      allowed: false;
      gate: HostedAiUsageGateDecisionWithSource;
      reason: "subscription_required" | "usage_unavailable";
    };

export async function readHostedPaidCapabilityAccess(input: {
  memberId: string;
  prisma?: PrismaClient | Prisma.TransactionClient;
}): Promise<HostedPaidCapabilityAccessResult> {
  const prisma = input.prisma ?? getPrisma();
  const gate = await readHostedAiUsageGate({ memberId: input.memberId, prisma });
  if (!gate.allowed) {
    return { allowed: false, gate, reason: "usage_unavailable" };
  }
  // Available usage alone does not prove paid funding: Starter and groups can
  // use house-funded capacity. A saved payment method grants no access.
  if (gate.allowanceSource === "direct_starter") {
    return { allowed: false, gate, reason: "subscription_required" };
  }
  if (gate.allowanceSource === "thread_container") {
    // A group runs on its owner's account, so the owner's own paid plan or
    // Family sponsorship funds paid capabilities for everyone in it.
    if (await hasPaidGroupOwner({ containerMemberId: input.memberId, prisma })) {
      return { allowed: true, gate, reason: "allowed" };
    }
    // Sponsorship activation follows verified payment. Otherwise use the
    // purchase projection maintained by fulfillment, settlement, and reversals;
    // the aggregate credit balance also includes non-purchased grants.
    const sponsorship = await prisma.hostedGroupSponsorshipAuthorization.findFirst({
      select: { id: true },
      where: { beneficiaryMemberId: input.memberId, status: "active" },
    });
    if (sponsorship) return { allowed: true, gate, reason: "allowed" };
    const purchase = await prisma.hostedUsageCreditPurchase.findFirst({
      select: { id: true },
      where: {
        beneficiaryMemberId: input.memberId,
        status: "fulfilled",
        paidAt: { not: null },
        remainingCreditUsdMicros: { gt: 0n },
      },
    });
    if (!purchase) {
      return { allowed: false, gate, reason: "subscription_required" };
    }
    return { allowed: true, gate, reason: "allowed" };
  }
  if (
    gate.allowanceSource !== "direct_paid_member_plan"
    && gate.allowanceSource !== "family_sponsored_plan"
  ) {
    return { allowed: false, gate, reason: "subscription_required" };
  }
  return { allowed: true, gate, reason: "allowed" };
}

export async function readHostedImageGenerationAccess(input: {
  memberId: string;
  prisma?: PrismaClient | Prisma.TransactionClient;
}): Promise<{ allowed: boolean; reason: HostedPaidCapabilityAccessReason }> {
  const access = await readHostedPaidCapabilityAccess(input);
  return { allowed: access.allowed, reason: access.reason };
}

async function hasPaidGroupOwner(input: {
  containerMemberId: string;
  prisma: PrismaClient | Prisma.TransactionClient;
}): Promise<boolean> {
  const container = await input.prisma.hostedThreadContainer.findUnique({
    where: { memberId: input.containerMemberId },
    select: {
      owner: {
        select: {
          id: true,
          billingStatus: true,
          suspendedAt: true,
          billingRef: {
            select: {
              currentBillingPhase: true,
              currentCheckoutOffer: true,
              stripeSubscriptionLookupKey: true,
            },
          },
        },
      },
    },
  });
  const owner = container?.owner;
  if (!owner || owner.suspendedAt !== null) return false;
  return hasHostedMemberOwnPaidBilling(owner)
    || hasHostedFamilySponsoredPlan({ memberId: owner.id, prisma: input.prisma });
}
