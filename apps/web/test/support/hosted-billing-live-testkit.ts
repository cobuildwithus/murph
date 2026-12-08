import { setTimeout as delay } from "node:timers/promises";

import type { PrismaClient } from "@prisma/client";

import { createHostedWebSmokeEnvironment } from "../../next-artifacts";
import {
  HOSTED_PULSE_TRIAL_POLICY_VERSION,
} from "../../src/lib/hosted-onboarding/billing-plans";

const prismaModuleSpecifier = new URL("../../src/lib/prisma.ts", import.meta.url).href;
const hostedMemberStoreModuleSpecifier = new URL(
  "../../src/lib/hosted-onboarding/hosted-member-store.ts",
  import.meta.url,
).href;
const hostedMemberBillingStoreModuleSpecifier = new URL(
  "../../src/lib/hosted-onboarding/hosted-member-billing-store.ts",
  import.meta.url,
).href;
const hostedMemberIdentityStoreModuleSpecifier = new URL(
  "../../src/lib/hosted-onboarding/hosted-member-identity-store.ts",
  import.meta.url,
).href;
const hostedCryptoDomainRootStoreModuleSpecifier = new URL(
  "../../src/lib/hosted-crypto/domain-root-store.ts",
  import.meta.url,
).href;
const hostedMemberIdentityFieldsModuleSpecifier = new URL(
  "../../src/lib/hosted-onboarding/member-identity-fields.ts",
  import.meta.url,
).href;
const hostedInviteServiceModuleSpecifier = new URL(
  "../../src/lib/hosted-onboarding/invite-service.ts",
  import.meta.url,
).href;
const hostedFamilyPlanModuleSpecifier = new URL(
  "../../src/lib/hosted-onboarding/family-plan.ts",
  import.meta.url,
).href;
const hostedUsageAllowanceModuleSpecifier = new URL(
  "../../src/lib/hosted-execution/usage-allowance.ts",
  import.meta.url,
).href;
const hostedGroupUsageFundingLocatorModuleSpecifier = new URL(
  "../../src/lib/hosted-groups/group-usage-funding-locator.ts",
  import.meta.url,
).href;

const DEFAULT_POLL_INTERVAL_MS = 300;
const DEFAULT_POLL_TIMEOUT_MS = 120_000;
const hostedBillingTestkitHostOnlyEnv = {
  DOCKER_BUILDKIT: process.env.DOCKER_BUILDKIT,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG,
  DOCKER_DEFAULT_PLATFORM: process.env.DOCKER_DEFAULT_PLATFORM,
};

export type HostedBillingStatusForTest =
  | "active"
  | "canceled"
  | "incomplete"
  | "not_started"
  | "past_due"
  | "paused"
  | "unpaid";

export type HostedBillingPlanCodeForTest =
  | "launch_edge_monthly"
  | "launch_group_monthly"
  | "launch_monthly";

export interface HostedBillingRefSeedForTest {
  currentBillingPhase: "paid" | "trial";
  currentBillingPlanCode: HostedBillingPlanCodeForTest;
  currentCheckoutOffer: "pulse_trial_7d" | "standard";
  currentPeriodEnd?: Date | null;
  currentPeriodStart?: Date | null;
  currentTrialEndsAt?: Date | null;
  currentTrialStartedAt?: Date | null;
  pulseTrialRedeemedAt?: Date | null;
  scheduledBillingEffectiveAt?: Date | null;
  scheduledBillingPlanCode?: HostedBillingPlanCodeForTest | null;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  stripeSubscriptionScheduleId?: string | null;
}

export interface HostedBillingMemberSeedForTest {
  billingRef?: HostedBillingRefSeedForTest | null;
  billingStatus: HostedBillingStatusForTest;
  environment?: NodeJS.ProcessEnv;
  memberId: string;
  /** Seeds the crypto-root marker used to detect an earlier activation. */
  previouslyActivated: boolean;
  verifiedEmail?: string | null;
  verifiedPhoneNumber?: string;
}

export interface HostedBillingProjectionForTest {
  billingStatus: HostedBillingStatusForTest;
  currentBillingPhase: string | null;
  currentBillingPlanCode: string | null;
  currentCheckoutOffer: string | null;
  currentPeriodEnd: Date | null;
  currentPeriodStart: Date | null;
  currentTrialEndsAt: Date | null;
  currentTrialStartedAt: Date | null;
  memberId: string;
  pulseTrialRedeemedAt: Date | null;
  scheduledBillingEffectiveAt: Date | null;
  scheduledBillingPlanCode: string | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripeSubscriptionScheduleId: string | null;
}

export interface HostedBillingUsageGateForTest {
  allowed: boolean;
  allowanceSource: string;
  billingPlanCode: string;
  limitUsdMicros: bigint;
  periodEnd: Date;
  periodStart: Date;
  remainingUsdMicros: bigint;
  spentUsdMicros: bigint;
}

export interface HostedFamilyProjectionForTest {
  billingActive: boolean;
  billingStatus: HostedBillingStatusForTest | null;
  currentBillingPhase: string | null;
  currentBillingPlanCode: string | null;
  groupId: string | null;
  memberPlanCode: string | null;
  memberRole: string | null;
  memberStatus: string | null;
  members: readonly {
    isOwner: boolean;
    memberId: string;
    planCode: string;
    role: string;
    status: string;
  }[];
  ownerMemberId: string | null;
  seats: {
    active: number;
    billed: number;
    invited: number;
    remaining: number;
    used: number;
  } | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
}

export async function provisionHostedBillingActivationProofForTest<TTx>(input: {
  memberId: string;
  previouslyActivated: boolean;
  provision: (input: {
    reason: string;
    tx: TTx;
    userId: string;
  }) => Promise<void>;
  tx: TTx;
}): Promise<void> {
  if (!input.previouslyActivated) {
    return;
  }
  await input.provision({
    reason: "hosted-billing-live.test-seed",
    tx: input.tx,
    userId: input.memberId,
  });
}

interface HostedBillingTestReader {
  hostedMember: {
    findUnique(input: unknown): Promise<{
      billingStatus: HostedBillingStatusForTest;
      id: string;
    } | null>;
  };
}

interface HostedBillingTestPrisma extends HostedBillingTestReader {
  $disconnect(): Promise<void>;
  $transaction<T>(
    run: (tx: HostedBillingTestTransaction) => Promise<T>,
  ): Promise<T>;
}

interface HostedBillingTestTransaction extends HostedBillingTestReader {
  hostedMember: HostedBillingTestReader["hostedMember"] & {
    update(input: unknown): Promise<unknown>;
  };
}

interface HostedPrismaModule {
  createPrismaClient(input: {
    databaseUrl: string;
    poolMax?: number;
  }): HostedBillingTestPrisma;
}

interface HostedUsageAllowanceModule {
  readHostedAiUsageGate(input: {
    memberId: string;
    now: Date;
    prisma: HostedBillingTestPrisma;
  }): Promise<HostedBillingUsageGateForTest>;
  resolveHostedAiUsageGate(input: {
    memberId: string;
    now: Date;
    prisma: PrismaClient;
  }): Promise<HostedBillingUsageGateForTest>;
}

export interface HostedGroupSponsorshipForTest {
  authorizationStatus: string | null;
  purchases: readonly {
    chargeOrdinal: number;
    createdAt: Date;
    id: string;
    paidAt: Date | null;
    status: string;
  }[];
  usageCreditBalanceUsdMicros: bigint;
}

export interface HostedStripeEventReceiptForTest {
  attemptCount: number;
  eventId: string;
  lastErrorCode: string | null;
  receivedAt: Date;
  status: string;
  stripeCreatedAt: Date;
  type: string;
}

interface HostedMemberStoreModule {
  createHostedMember(input: {
    billingStatus: "active" | "not_started";
    memberId: string;
    prisma: HostedBillingTestTransaction;
  }): Promise<unknown>;
  upsertHostedMemberEmailAuthorization(input: {
    directPublicSender: {
      address: string;
      authorizedAt: Date;
    };
    memberId: string;
    prisma: HostedBillingTestTransaction;
    verifiedEmail: {
      address: string;
      verifiedAt: Date;
    };
  }): Promise<unknown>;
}

interface HostedMemberBillingStoreModule {
  readHostedMemberStripeBillingRef(input: {
    memberId: string;
    prisma: HostedBillingTestPrisma;
  }): Promise<{
    currentBillingPhase?: string | null;
    currentBillingPlanCode?: string | null;
    currentCheckoutOffer?: string | null;
    currentPeriodEnd?: Date | null;
    currentPeriodStart?: Date | null;
    currentTrialEndsAt?: Date | null;
    currentTrialStartedAt?: Date | null;
    memberId: string;
    pulseTrialRedeemedAt?: Date | null;
    scheduledBillingEffectiveAt?: Date | null;
    scheduledBillingPlanCode?: string | null;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
    stripeSubscriptionScheduleId?: string | null;
  } | null>;
  writeHostedMemberStripeBillingRefTx(input: {
    currentBillingPhase: "paid" | "trial";
    currentBillingPlanCode: HostedBillingPlanCodeForTest;
    currentCheckoutOffer: "pulse_trial_7d" | "standard";
    currentPeriodEnd?: Date | null;
    currentPeriodStart?: Date | null;
    currentTrialEndsAt?: Date | null;
    currentTrialStartedAt?: Date | null;
    memberId: string;
    pulseTrialPolicyVersion?: string | null;
    pulseTrialRedeemedAt?: Date | null;
    pulseTrialStartSource?: "checkout" | null;
    scheduledBillingEffectiveAt?: Date | null;
    scheduledBillingPlanCode?: HostedBillingPlanCodeForTest | null;
    stripeCustomerId?: string | null;
    stripeSubscriptionId?: string | null;
    stripeSubscriptionScheduleId?: string | null;
    tx: HostedBillingTestTransaction;
  }): Promise<unknown>;
}

interface HostedMemberIdentityStoreModule {
  upsertHostedMemberIdentity(input: {
    maskedPhoneNumberHint: string | null;
    memberId: string;
    phoneLookupKey: string | null;
    phoneNumber: string | null;
    phoneNumberVerifiedAt: Date | null;
    prisma: HostedBillingTestTransaction;
    signupPhoneNumber: string | null;
  }): Promise<unknown>;
}

interface HostedCryptoDomainRootStoreModule {
  provisionHostedCryptoDomainRootsForUserTx(input: {
    reason: string;
    tx: HostedBillingTestTransaction;
    userId: string;
  }): Promise<void>;
}

interface HostedInviteServiceModule {
  issueHostedInvite(input: {
    channel: "web";
    memberId: string;
    prisma: HostedBillingTestPrisma;
  }): Promise<{ inviteCode: string }>;
}

interface HostedFamilyPlanModule {
  readHostedAccountGroupStripeBillingRef(input: {
    groupId: string;
    prisma: HostedBillingTestPrisma;
  }): Promise<{
    currentBillingPhase: string | null;
    currentBillingPlanCode: string | null;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
  } | null>;
  readHostedFamilyAccessForMember(input: {
    memberId: string;
    prisma: HostedBillingTestPrisma;
  }): Promise<{
    group: {
      billingStatus: HostedBillingStatusForTest;
      id: string;
      ownerMemberId: string;
    };
    groupId: string;
    planCode: string;
    role: string;
    status: string;
  } | null>;
  readHostedFamilyOwnerSnapshotForMember(input: {
    memberId: string;
    prisma: HostedBillingTestPrisma;
  }): Promise<{
    billingActive: boolean;
    billingStatus: HostedBillingStatusForTest;
    groupId: string;
    members: readonly {
      isOwner: boolean;
      memberId: string;
      planCode: string;
      role: string;
      status: string;
    }[];
    ownerMemberId: string;
    seats: {
      active: number;
      billed: number;
      invited: number;
      remaining: number;
      used: number;
    };
  } | null>;
}

interface HostedBillingTestModules {
  buildHostedMemberPhoneIdentityFields(phoneNumber: string): Pick<
    Parameters<HostedMemberIdentityStoreModule["upsertHostedMemberIdentity"]>[0],
    "maskedPhoneNumberHint" | "phoneLookupKey" | "phoneNumber"
    | "phoneNumberVerifiedAt"
  >;
  createHostedMember: HostedMemberStoreModule["createHostedMember"];
  createPrismaClient: HostedPrismaModule["createPrismaClient"];
  issueHostedInvite: HostedInviteServiceModule["issueHostedInvite"];
  provisionHostedCryptoDomainRootsForUserTx:
    HostedCryptoDomainRootStoreModule["provisionHostedCryptoDomainRootsForUserTx"];
  readHostedAccountGroupStripeBillingRef:
    HostedFamilyPlanModule["readHostedAccountGroupStripeBillingRef"];
  readHostedFamilyAccessForMember:
    HostedFamilyPlanModule["readHostedFamilyAccessForMember"];
  readHostedFamilyOwnerSnapshotForMember:
    HostedFamilyPlanModule["readHostedFamilyOwnerSnapshotForMember"];
  readHostedMemberStripeBillingRef:
    HostedMemberBillingStoreModule["readHostedMemberStripeBillingRef"];
  upsertHostedMemberIdentity:
    HostedMemberIdentityStoreModule["upsertHostedMemberIdentity"];
  upsertHostedMemberEmailAuthorization:
    HostedMemberStoreModule["upsertHostedMemberEmailAuthorization"];
  writeHostedMemberStripeBillingRefTx:
    HostedMemberBillingStoreModule["writeHostedMemberStripeBillingRefTx"];
}

export async function seedHostedBillingMemberForTest(
  input: HostedBillingMemberSeedForTest,
): Promise<void> {
  if (!input.memberId.trim()) {
    throw new TypeError("Hosted billing member seed requires a member id.");
  }

  await withHostedBillingTestkit(input.environment, async ({ modules, prisma }) => {
    await prisma.$transaction(async (tx) => {
      const existing = await tx.hostedMember.findUnique({
        select: { id: true },
        where: { id: input.memberId },
      });
      if (!existing) {
        await modules.createHostedMember({
          billingStatus: input.billingStatus === "active" ? "active" : "not_started",
          memberId: input.memberId,
          prisma: tx,
        });
        await modules.upsertHostedMemberIdentity({
          maskedPhoneNumberHint: null,
          memberId: input.memberId,
          phoneLookupKey: null,
          phoneNumber: null,
          phoneNumberVerifiedAt: null,
          prisma: tx,

          signupPhoneNumber: null,


          ...(input.verifiedPhoneNumber
            ? {
                ...modules.buildHostedMemberPhoneIdentityFields(input.verifiedPhoneNumber),
                phoneNumberVerifiedAt: new Date(),

              }
            : {}),
        });
      }

      await provisionHostedBillingActivationProofForTest({
        memberId: input.memberId,
        previouslyActivated: input.previouslyActivated,
        provision: modules.provisionHostedCryptoDomainRootsForUserTx,
        tx,
      });

      await tx.hostedMember.update({
        data: {
          billingStatus: input.billingStatus,
          initialOnboardingCompletedAt: new Date(),
          suspendedAt: null,
        },
        where: { id: input.memberId },
      });

      const verifiedEmail = input.verifiedEmail?.trim().toLowerCase() || null;
      if (verifiedEmail) {
        const verifiedAt = new Date();
        await modules.upsertHostedMemberEmailAuthorization({
          directPublicSender: {
            address: verifiedEmail,
            authorizedAt: verifiedAt,
          },
          memberId: input.memberId,
          prisma: tx,
          verifiedEmail: {
            address: verifiedEmail,
            verifiedAt,
          },
        });
      }

      if (input.billingRef) {
        const trial = input.billingRef.currentCheckoutOffer === "pulse_trial_7d";
        await modules.writeHostedMemberStripeBillingRefTx({
          ...input.billingRef,
          memberId: input.memberId,
          ...(trial
            ? {
                pulseTrialPolicyVersion: HOSTED_PULSE_TRIAL_POLICY_VERSION,
                pulseTrialRedeemedAt:
                  input.billingRef.pulseTrialRedeemedAt
                  ?? input.billingRef.currentTrialStartedAt
                  ?? new Date(),
                pulseTrialStartSource: "checkout" as const,
              }
            : {}),
          tx,
        });
      }
    });
  });
}

export async function issueHostedWebInviteForTest(input: {
  environment?: NodeJS.ProcessEnv;
  memberId: string;
}): Promise<{ inviteCode: string }> {
  return withHostedBillingTestkit(input.environment, async ({ modules, prisma }) => {
    const invite = await modules.issueHostedInvite({
      channel: "web",
      memberId: input.memberId,
      prisma,
    });
    return { inviteCode: invite.inviteCode };
  });
}

export async function readHostedBillingProjectionForTest(input: {
  environment?: NodeJS.ProcessEnv;
  memberId: string;
}): Promise<HostedBillingProjectionForTest> {
  return withHostedBillingTestkit(input.environment, async ({ modules, prisma }) => {
    const [member, billingRef] = await Promise.all([
      prisma.hostedMember.findUnique({
        select: { billingStatus: true, id: true },
        where: { id: input.memberId },
      }),
      modules.readHostedMemberStripeBillingRef({
        memberId: input.memberId,
        prisma,
      }),
    ]);
    if (!member) {
      throw new Error("Hosted billing projection member was not found.");
    }
    return {
      billingStatus: member.billingStatus,
      currentBillingPhase: billingRef?.currentBillingPhase ?? null,
      currentBillingPlanCode: billingRef?.currentBillingPlanCode ?? null,
      currentCheckoutOffer: billingRef?.currentCheckoutOffer ?? null,
      currentPeriodEnd: billingRef?.currentPeriodEnd ?? null,
      currentPeriodStart: billingRef?.currentPeriodStart ?? null,
      currentTrialEndsAt: billingRef?.currentTrialEndsAt ?? null,
      currentTrialStartedAt: billingRef?.currentTrialStartedAt ?? null,
      memberId: member.id,
      pulseTrialRedeemedAt: billingRef?.pulseTrialRedeemedAt ?? null,
      scheduledBillingEffectiveAt: billingRef?.scheduledBillingEffectiveAt ?? null,
      scheduledBillingPlanCode: billingRef?.scheduledBillingPlanCode ?? null,
      stripeCustomerId: billingRef?.stripeCustomerId ?? null,
      stripeSubscriptionId: billingRef?.stripeSubscriptionId ?? null,
      stripeSubscriptionScheduleId:
        billingRef?.stripeSubscriptionScheduleId ?? null,
    };
  });
}

export async function readHostedBillingUsageGateForTest(input: {
  at: Date;
  environment?: NodeJS.ProcessEnv;
  memberId: string;
}): Promise<HostedBillingUsageGateForTest> {
  return withHostedBillingTestkit(input.environment, async ({ prisma }) => {
    const usageAllowance: HostedUsageAllowanceModule = await import(
      hostedUsageAllowanceModuleSpecifier
    );
    // Stripe Test Clocks move provider time, not the Web process's wall clock.
    // Use the production read owner's explicit time input to select that period.
    return usageAllowance.readHostedAiUsageGate({
      memberId: input.memberId,
      now: input.at,
      prisma,
    });
  });
}

/**
 * The mutating gate a runtime turn passes through. Unlike the read above, it
 * admits the room's next automatic sponsorship refill when capacity is low.
 */
export async function resolveHostedBillingUsageGateForTest(input: {
  environment?: NodeJS.ProcessEnv;
  memberId: string;
}): Promise<HostedBillingUsageGateForTest> {
  return withHostedBillingPrismaClient(input.environment, async (prisma) => {
    const usageAllowance: HostedUsageAllowanceModule = await import(
      hostedUsageAllowanceModuleSpecifier
    );
    return usageAllowance.resolveHostedAiUsageGate({
      memberId: input.memberId,
      now: new Date(),
      prisma,
    });
  });
}

/** A group room whose included usage is funded by its paid owner. */
export async function seedHostedGroupRoomForTest(input: {
  environment?: NodeJS.ProcessEnv;
  monthlyUsageLimitUsdMicros: bigint;
  ownerMemberId: string;
  roomMemberId: string;
}): Promise<void> {
  await withHostedBillingPrismaClient(input.environment, async (prisma) => {
    await prisma.$transaction(async (tx) => {
      await tx.hostedMember.create({
        data: { billingStatus: "not_started", id: input.roomMemberId },
      });
      await tx.hostedThreadContainer.create({
        data: {
          memberId: input.roomMemberId,
          monthlyUsageLimitUsdMicros: input.monthlyUsageLimitUsdMicros,
          ownerMemberId: input.ownerMemberId,
        },
      });
    });
  });
}

/** The signed funding link a room's pause notice carries. */
export async function buildHostedGroupUsageFundingLocatorForTest(input: {
  hostedAppSessionHmacKey: string;
  runtimeMemberId: string;
}): Promise<string> {
  const locatorModule: {
    buildHostedGroupUsageFundingLocatorForRuntimeMember(
      runtimeMemberId: string,
      environment: Readonly<Record<string, string | undefined>>,
    ): string | null;
  } = await import(hostedGroupUsageFundingLocatorModuleSpecifier);
  const locator = locatorModule.buildHostedGroupUsageFundingLocatorForRuntimeMember(
    input.runtimeMemberId,
    { HOSTED_APP_SESSION_HMAC_KEY: input.hostedAppSessionHmacKey },
  );
  if (!locator) {
    throw new Error("Hosted group funding locator could not be signed.");
  }
  return locator;
}

export async function setHostedUsagePeriodSpentForTest(input: {
  environment?: NodeJS.ProcessEnv;
  memberId: string;
  periodStart: Date;
  spentUsdMicros: bigint;
}): Promise<void> {
  await withHostedBillingPrismaClient(input.environment, async (prisma) => {
    const updated = await prisma.hostedAiUsagePeriod.updateMany({
      data: { spentUsdMicros: input.spentUsdMicros },
      where: { memberId: input.memberId, periodStart: input.periodStart },
    });
    if (updated.count !== 1) {
      throw new Error("Hosted usage period was not found for the spend seed.");
    }
  });
}

export async function readHostedGroupSponsorshipForTest(input: {
  environment?: NodeJS.ProcessEnv;
  roomMemberId: string;
}): Promise<HostedGroupSponsorshipForTest> {
  return withHostedBillingPrismaClient(input.environment, async (prisma) => {
    const [authorization, purchases, room] = await Promise.all([
      prisma.hostedGroupSponsorshipAuthorization.findFirst({
        orderBy: { createdAt: "desc" },
        select: { status: true },
        where: { beneficiaryMemberId: input.roomMemberId },
      }),
      prisma.hostedUsageCreditPurchase.findMany({
        orderBy: { groupSponsorshipChargeOrdinal: "asc" },
        select: {
          createdAt: true,
          groupSponsorshipChargeOrdinal: true,
          id: true,
          paidAt: true,
          status: true,
        },
        where: {
          beneficiaryMemberId: input.roomMemberId,
          groupSponsorshipChargeOrdinal: { not: null },
        },
      }),
      prisma.hostedMember.findUnique({
        select: { usageCreditBalanceUsdMicros: true },
        where: { id: input.roomMemberId },
      }),
    ]);
    if (!room) {
      throw new Error("Hosted group room was not found.");
    }
    return {
      authorizationStatus: authorization?.status ?? null,
      purchases: purchases.map((purchase) => ({
        chargeOrdinal: purchase.groupSponsorshipChargeOrdinal ?? -1,
        createdAt: purchase.createdAt,
        id: purchase.id,
        paidAt: purchase.paidAt,
        status: purchase.status,
      })),
      usageCreditBalanceUsdMicros: room.usageCreditBalanceUsdMicros ?? 0n,
    };
  });
}

export async function waitForHostedGroupSponsorshipForTest(input: {
  environment?: NodeJS.ProcessEnv;
  label: string;
  ready: (sponsorship: HostedGroupSponsorshipForTest) => boolean;
  roomMemberId: string;
  timeoutMs?: number;
}): Promise<HostedGroupSponsorshipForTest> {
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_POLL_TIMEOUT_MS);
  let sponsorship = await readHostedGroupSponsorshipForTest(input);
  while (!input.ready(sponsorship) && Date.now() < deadline) {
    await delay(DEFAULT_POLL_INTERVAL_MS);
    sponsorship = await readHostedGroupSponsorshipForTest(input);
  }
  if (!input.ready(sponsorship)) {
    const purchases = sponsorship.purchases
      .map((purchase) => `${purchase.chargeOrdinal}:${purchase.status}`)
      .join(",");
    throw new Error(
      `Timed out waiting for group sponsorship: ${input.label}.`
      + ` Last state (authorization=${sponsorship.authorizationStatus ?? "absent"},`
      + ` purchases=${purchases || "none"}).`,
    );
  }
  return sponsorship;
}

/** The pointer receipts Murph wrote for these Stripe event ids. */
export async function readHostedStripeEventReceiptsForTest(input: {
  environment?: NodeJS.ProcessEnv;
  eventIds: readonly string[];
}): Promise<HostedStripeEventReceiptForTest[]> {
  return withHostedBillingPrismaClient(input.environment, async (prisma) =>
    await prisma.hostedStripeEvent.findMany({
      orderBy: { eventId: "asc" },
      select: {
        attemptCount: true,
        eventId: true,
        lastErrorCode: true,
        receivedAt: true,
        status: true,
        stripeCreatedAt: true,
        type: true,
      },
      where: { eventId: { in: [...input.eventIds] } },
    })
  );
}

export async function readHostedFamilyProjectionForTest(input: {
  environment?: NodeJS.ProcessEnv;
  memberId: string;
}): Promise<HostedFamilyProjectionForTest> {
  return withHostedBillingTestkit(input.environment, async ({ modules, prisma }) => {
    const [ownerSnapshot, membership] = await Promise.all([
      modules.readHostedFamilyOwnerSnapshotForMember({
        memberId: input.memberId,
        prisma,
      }),
      modules.readHostedFamilyAccessForMember({
        memberId: input.memberId,
        prisma,
      }),
    ]);
    const groupId = ownerSnapshot?.groupId ?? membership?.groupId ?? null;
    const billingRef = groupId
      ? await modules.readHostedAccountGroupStripeBillingRef({ groupId, prisma })
      : null;
    return {
      billingActive: ownerSnapshot?.billingActive
        ?? (membership?.group.billingStatus === "active"),
      billingStatus: ownerSnapshot?.billingStatus
        ?? membership?.group.billingStatus
        ?? null,
      currentBillingPhase: billingRef?.currentBillingPhase ?? null,
      currentBillingPlanCode: billingRef?.currentBillingPlanCode ?? null,
      groupId,
      memberPlanCode: membership?.planCode ?? null,
      memberRole: membership?.role ?? null,
      memberStatus: membership?.status ?? null,
      members: ownerSnapshot?.members ?? [],
      ownerMemberId: ownerSnapshot?.ownerMemberId
        ?? membership?.group.ownerMemberId
        ?? null,
      seats: ownerSnapshot?.seats ?? null,
      stripeCustomerId: billingRef?.stripeCustomerId ?? null,
      stripeSubscriptionId: billingRef?.stripeSubscriptionId ?? null,
    };
  });
}

export async function waitForHostedBillingProjectionForTest(input: {
  environment?: NodeJS.ProcessEnv;
  label: string;
  memberId: string;
  ready: (projection: HostedBillingProjectionForTest) => boolean;
  timeoutMs?: number;
}): Promise<HostedBillingProjectionForTest> {
  return pollHostedProjection({
    label: input.label,
    read: () => readHostedBillingProjectionForTest(input),
    ready: input.ready,
    timeoutMs: input.timeoutMs,
  });
}

export async function waitForHostedFamilyProjectionForTest(input: {
  environment?: NodeJS.ProcessEnv;
  label: string;
  memberId: string;
  ready: (projection: HostedFamilyProjectionForTest) => boolean;
  timeoutMs?: number;
}): Promise<HostedFamilyProjectionForTest> {
  return pollHostedProjection({
    label: input.label,
    read: () => readHostedFamilyProjectionForTest(input),
    ready: input.ready,
    timeoutMs: input.timeoutMs,
  });
}

async function pollHostedProjection<
  T extends HostedBillingProjectionForTest | HostedFamilyProjectionForTest,
>(input: {
  label: string;
  read: () => Promise<T>;
  ready: (projection: T) => boolean;
  timeoutMs?: number;
}): Promise<T> {
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_POLL_TIMEOUT_MS);
  let projection = await input.read();
  while (!input.ready(projection) && Date.now() < deadline) {
    await delay(DEFAULT_POLL_INTERVAL_MS);
    projection = await input.read();
  }
  if (!input.ready(projection)) {
    throw new Error(
      `Timed out waiting for local billing projection: ${input.label}.`
      + ` Last projection (${describeHostedProjection(projection)}).`,
    );
  }
  return projection;
}

function describeHostedProjection(
  projection: HostedBillingProjectionForTest | HostedFamilyProjectionForTest,
): string {
  const planCodes = [
    "launch_edge_monthly", "launch_family_monthly", "launch_group_monthly", "launch_monthly",
  ];
  // Select closed scalar fields only; never serialize the projection or its members.
  const fields = [
    `status=${projectionEnum(projection.billingStatus, [
      "active", "canceled", "incomplete", "not_started", "past_due", "paused", "unpaid",
    ])}`,
    `plan=${projectionEnum(projection.currentBillingPlanCode, planCodes)}`,
    `phase=${projectionEnum(projection.currentBillingPhase, ["paid", "trial"])}`,
    `customerPresent=${projection.stripeCustomerId !== null}`,
    `subscriptionPresent=${projection.stripeSubscriptionId !== null}`,
  ];
  if ("members" in projection) {
    fields.push(
      `groupPresent=${projection.groupId !== null}`,
      `ownerPresent=${projection.ownerMemberId !== null}`,
      `billingActive=${projection.billingActive === true ? "active"
        : projection.billingActive === false ? "inactive" : "unknown"}`,
      `memberPlan=${projectionEnum(projection.memberPlanCode, ["pulse", "edge", "max"])}`,
      `memberRole=${projectionEnum(projection.memberRole, ["owner", "member"])}`,
      `memberStatus=${projectionEnum(projection.memberStatus, ["active", "removed"])}`,
      `memberCount=${projectionCount(projection.members.length)}`,
      `seatsPresent=${projection.seats !== null}`,
      `activeSeats=${projectionCount(projection.seats?.active)}`,
      `billedSeats=${projectionCount(projection.seats?.billed)}`,
    );
  } else {
    fields.push(
      `offer=${projectionEnum(projection.currentCheckoutOffer, ["pulse_trial_7d", "standard"])}`,
      `periodStartPresent=${projection.currentPeriodStart !== null}`,
      `periodEndPresent=${projection.currentPeriodEnd !== null}`,
      `trialStartPresent=${projection.currentTrialStartedAt !== null}`,
      `trialEndPresent=${projection.currentTrialEndsAt !== null}`,
      `trialRedeemedPresent=${projection.pulseTrialRedeemedAt !== null}`,
      `scheduledPlan=${projectionEnum(projection.scheduledBillingPlanCode, planCodes)}`,
      `scheduledEffectivePresent=${projection.scheduledBillingEffectiveAt !== null}`,
      `schedulePresent=${projection.stripeSubscriptionScheduleId !== null}`,
    );
  }
  return fields.join(", ");
}

function projectionEnum(value: unknown, allowed: readonly string[]): string {
  return value === null ? "absent" : allowed.find((entry) => entry === value) ?? "unknown";
}

function projectionCount(value: number | undefined): number | "absent" | "unknown" | "100+" {
  if (value === undefined) return "absent";
  if (!Number.isSafeInteger(value) || value < 0) return "unknown";
  return value >= 100 ? "100+" : value;
}

async function withHostedBillingTestkit<T>(
  source: NodeJS.ProcessEnv | undefined,
  run: (input: {
    modules: HostedBillingTestModules;
    prisma: HostedBillingTestPrisma;
  }) => Promise<T>,
): Promise<T> {
  const scope = applyHostedBillingTestkitEnvironment(source);
  let prisma: HostedBillingTestPrisma | null = null;
  try {
    const modules = await loadHostedBillingTestModules(scope.environment);
    const databaseUrl = scope.environment.DATABASE_URL?.trim();
    if (!databaseUrl) {
      throw new Error("Hosted billing testkit requires DATABASE_URL.");
    }
    prisma = modules.createPrismaClient({ databaseUrl, poolMax: 1 });
    return await run({ modules, prisma });
  } finally {
    await prisma?.$disconnect();
    scope.restore();
  }
}

async function withHostedBillingPrismaClient<T>(
  source: NodeJS.ProcessEnv | undefined,
  run: (prisma: PrismaClient) => Promise<T>,
): Promise<T> {
  const scope = applyHostedBillingTestkitEnvironment(source);
  let prisma: PrismaClient | null = null;
  try {
    const prismaModule: {
      createPrismaClient(input: { databaseUrl: string; poolMax?: number }): PrismaClient;
    } = await import(prismaModuleSpecifier);
    const databaseUrl = scope.environment.DATABASE_URL?.trim();
    if (!databaseUrl) {
      throw new Error("Hosted billing testkit requires DATABASE_URL.");
    }
    prisma = prismaModule.createPrismaClient({ databaseUrl, poolMax: 1 });
    return await run(prisma);
  } finally {
    await prisma?.$disconnect();
    scope.restore();
  }
}

function applyHostedBillingTestkitEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): { environment: NodeJS.ProcessEnv; restore(): void } {
  const environment = createHostedWebSmokeEnvironment(source);
  const keys = new Set([
    ...Object.keys(environment),
    ...Object.keys(hostedBillingTestkitHostOnlyEnv),
  ]);
  const previous = new Map(
    [...keys].map((key) => [key, process.env[key]] as const),
  );
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(hostedBillingTestkitHostOnlyEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  clearHostedBillingTestkitGlobals();
  return {
    environment,
    restore: () => {
      for (const [key, value] of previous) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      clearHostedBillingTestkitGlobals();
    },
  };
}

async function loadHostedBillingTestModules(
  environment: NodeJS.ProcessEnv,
): Promise<HostedBillingTestModules> {
  const [
    prismaModule,
    memberStoreModule,
    memberBillingStoreModule,
    memberIdentityStoreModule,
    memberIdentityFieldsModule,
    cryptoDomainRootStoreModule,
    inviteServiceModule,
    familyPlanModule,
  ] = await Promise.all([
    import(prismaModuleSpecifier),
    import(hostedMemberStoreModuleSpecifier),
    import(hostedMemberBillingStoreModuleSpecifier),
    import(hostedMemberIdentityStoreModuleSpecifier),
    import(hostedMemberIdentityFieldsModuleSpecifier),
    import(hostedCryptoDomainRootStoreModuleSpecifier),
    import(hostedInviteServiceModuleSpecifier),
    import(hostedFamilyPlanModuleSpecifier),
  ]);
  if (environment.DATABASE_URL) {
    process.env.DATABASE_URL = environment.DATABASE_URL;
  }
  const prisma = prismaModule as HostedPrismaModule;
  const memberStore = memberStoreModule as HostedMemberStoreModule;
  const memberBillingStore = memberBillingStoreModule as HostedMemberBillingStoreModule;
  const memberIdentityStore = memberIdentityStoreModule as HostedMemberIdentityStoreModule;
  const cryptoDomainRootStore =
    cryptoDomainRootStoreModule as HostedCryptoDomainRootStoreModule;
  const inviteService = inviteServiceModule as HostedInviteServiceModule;
  const familyPlan = familyPlanModule as HostedFamilyPlanModule;
  return {
    createHostedMember: memberStore.createHostedMember,
    buildHostedMemberPhoneIdentityFields:
      memberIdentityFieldsModule.buildHostedMemberPhoneIdentityFields,
    createPrismaClient: prisma.createPrismaClient,
    issueHostedInvite: inviteService.issueHostedInvite,
    provisionHostedCryptoDomainRootsForUserTx:
      cryptoDomainRootStore.provisionHostedCryptoDomainRootsForUserTx,
    readHostedAccountGroupStripeBillingRef:
      familyPlan.readHostedAccountGroupStripeBillingRef,
    readHostedFamilyAccessForMember: familyPlan.readHostedFamilyAccessForMember,
    readHostedFamilyOwnerSnapshotForMember:
      familyPlan.readHostedFamilyOwnerSnapshotForMember,
    readHostedMemberStripeBillingRef:
      memberBillingStore.readHostedMemberStripeBillingRef,
    upsertHostedMemberIdentity: memberIdentityStore.upsertHostedMemberIdentity,
    upsertHostedMemberEmailAuthorization:
      memberStore.upsertHostedMemberEmailAuthorization,
    writeHostedMemberStripeBillingRefTx:
      memberBillingStore.writeHostedMemberStripeBillingRefTx,
  };
}

function clearHostedBillingTestkitGlobals(): void {
  const globalState = globalThis as typeof globalThis & {
    __murphHostedOnboardingEnv?: unknown;
    __murphHostedOnboardingStripe?: unknown;
  };
  delete globalState.__murphHostedOnboardingEnv;
  delete globalState.__murphHostedOnboardingStripe;
}
