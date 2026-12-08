import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ family: vi.fn(), gate: vi.fn() }));
vi.mock("@/src/lib/hosted-execution/usage-allowance", () => ({
  hasHostedFamilySponsoredPlan: mocks.family,
  readHostedAiUsageGate: mocks.gate,
}));
import {
  readHostedImageGenerationAccess,
  readHostedPaidCapabilityAccess,
} from "@/src/lib/hosted-onboarding/image-generation-access";

const prisma = {
  hostedGroupSponsorshipAuthorization: { findFirst: vi.fn() },
  hostedThreadContainer: { findUnique: vi.fn() },
  hostedUsageCreditPurchase: { findFirst: vi.fn() },
};
const owner = (input: {
  billingStatus?: string;
  currentBillingPhase?: string | null;
  suspendedAt?: Date | null;
} = {}) => ({
  owner: {
    id: "owner_synthetic",
    billingStatus: input.billingStatus ?? "active",
    suspendedAt: input.suspendedAt ?? null,
    billingRef: input.currentBillingPhase === undefined
      ? null
      : { currentBillingPhase: input.currentBillingPhase, currentCheckoutOffer: null, stripeSubscriptionLookupKey: null },
  },
});
const read = () => readHostedImageGenerationAccess({ memberId: "member_synthetic", prisma: prisma as never });
describe("image funding authority", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    prisma.hostedGroupSponsorshipAuthorization.findFirst.mockResolvedValue(null);
    prisma.hostedUsageCreditPurchase.findFirst.mockResolvedValue(null);
    prisma.hostedThreadContainer.findUnique.mockResolvedValue(owner({ billingStatus: "not_started" }));
    mocks.family.mockResolvedValue(false);
  });

  it("requires subscription access while Starter text usage remains available", async () => {
    mocks.gate.mockResolvedValue({ allowed: true, allowanceSource: "direct_starter" });
    await expect(read()).resolves.toEqual({ allowed: false, reason: "subscription_required" });
    expect(mocks.gate).toHaveBeenCalledExactlyOnceWith({ memberId: "member_synthetic", prisma });
    expect(prisma.hostedGroupSponsorshipAuthorization.findFirst).not.toHaveBeenCalled();
    expect(prisma.hostedUsageCreditPurchase.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ["direct_paid_member_plan", "launch_monthly"],
    ["direct_paid_member_plan", "launch_group_monthly"],
    ["direct_paid_member_plan", "launch_edge_monthly"],
    ["direct_paid_member_plan", "launch_max_monthly"],
    ["family_sponsored_plan", "launch_family_monthly"],
  ])("preserves active %s / %s image access", async (allowanceSource, billingPlanCode) => {
    mocks.gate.mockResolvedValue({ allowed: true, allowanceSource, billingPlanCode });
    await expect(read()).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(prisma.hostedGroupSponsorshipAuthorization.findFirst).not.toHaveBeenCalled();
    expect(prisma.hostedUsageCreditPurchase.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ["house allowance only", 0n],
    ["ops-granted credit only", 5_000_000n],
  ])("denies a group with %s", async (_label, usageCreditBalanceUsdMicros) => {
    mocks.gate.mockResolvedValue({
      allowed: true, allowanceSource: "thread_container", usageCreditBalanceUsdMicros,
    });
    await expect(read()).resolves.toEqual({ allowed: false, reason: "subscription_required" });
    expect(prisma.hostedGroupSponsorshipAuthorization.findFirst).toHaveBeenCalledExactlyOnceWith({
      select: { id: true },
      where: { beneficiaryMemberId: "member_synthetic", status: "active" },
    });
    expect(prisma.hostedUsageCreditPurchase.findFirst).toHaveBeenCalledExactlyOnceWith({
      select: { id: true },
      where: {
        beneficiaryMemberId: "member_synthetic",
        status: "fulfilled",
        paidAt: { not: null },
        remainingCreditUsdMicros: { gt: 0n },
      },
    });
  });

  it("lets everyone in a group make images when its owner pays for a plan", async () => {
    mocks.gate.mockResolvedValue({ allowed: true, allowanceSource: "thread_container" });
    prisma.hostedThreadContainer.findUnique.mockResolvedValue(owner({ currentBillingPhase: "paid" }));
    await expect(read()).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(prisma.hostedThreadContainer.findUnique).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { memberId: "member_synthetic" } }),
    );
    expect(mocks.family).not.toHaveBeenCalled();
    expect(prisma.hostedGroupSponsorshipAuthorization.findFirst).not.toHaveBeenCalled();
    expect(prisma.hostedUsageCreditPurchase.findFirst).not.toHaveBeenCalled();
  });

  it("lets everyone in a group make images when its owner is on a paid Family plan", async () => {
    mocks.gate.mockResolvedValue({ allowed: true, allowanceSource: "thread_container" });
    mocks.family.mockResolvedValue(true);
    await expect(read()).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(mocks.family).toHaveBeenCalledExactlyOnceWith({ memberId: "owner_synthetic", prisma });
    expect(prisma.hostedGroupSponsorshipAuthorization.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ["a Starter owner", owner()],
    ["a lapsed paid owner", owner({ billingStatus: "past_due", currentBillingPhase: "paid" })],
    ["a trial owner", owner({ currentBillingPhase: "trial" })],
    ["a suspended paid owner", owner({ currentBillingPhase: "paid", suspendedAt: new Date("2026-01-01T00:00:00Z") })],
  ])("does not fund group images from %s", async (_label, container) => {
    mocks.gate.mockResolvedValue({ allowed: true, allowanceSource: "thread_container" });
    prisma.hostedThreadContainer.findUnique.mockResolvedValue(container);
    await expect(read()).resolves.toEqual({ allowed: false, reason: "subscription_required" });
  });

  it("does not fund group images from a suspended owner's Family plan", async () => {
    mocks.gate.mockResolvedValue({ allowed: true, allowanceSource: "thread_container" });
    prisma.hostedThreadContainer.findUnique.mockResolvedValue(
      owner({ suspendedAt: new Date("2026-01-01T00:00:00Z") }),
    );
    mocks.family.mockResolvedValue(true);
    await expect(read()).resolves.toEqual({ allowed: false, reason: "subscription_required" });
    expect(mocks.family).not.toHaveBeenCalled();
  });

  it("allows an active group sponsorship without another purchase read", async () => {
    mocks.gate.mockResolvedValue({ allowed: true, allowanceSource: "thread_container" });
    prisma.hostedGroupSponsorshipAuthorization.findFirst.mockResolvedValue({ id: "sponsorship_synthetic" });
    await expect(read()).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(prisma.hostedGroupSponsorshipAuthorization.findFirst).toHaveBeenCalledOnce();
    expect(prisma.hostedUsageCreditPurchase.findFirst).not.toHaveBeenCalled();
  });

  it("allows remaining paid group credit without an active sponsorship", async () => {
    mocks.gate.mockResolvedValue({ allowed: true, allowanceSource: "thread_container" });
    prisma.hostedUsageCreditPurchase.findFirst.mockResolvedValue({ id: "purchase_synthetic" });
    await expect(read()).resolves.toEqual({ allowed: true, reason: "allowed" });
  });

  it("rechecks group funding after sponsorship cancellation and paid credit depletion", async () => {
    mocks.gate.mockResolvedValue({ allowed: true, allowanceSource: "thread_container" });
    prisma.hostedGroupSponsorshipAuthorization.findFirst
      .mockResolvedValueOnce({ id: "sponsorship_synthetic" });
    prisma.hostedUsageCreditPurchase.findFirst
      .mockResolvedValueOnce({ id: "purchase_synthetic" });
    await expect(read()).resolves.toEqual({ allowed: true, reason: "allowed" });
    await expect(read()).resolves.toEqual({ allowed: true, reason: "allowed" });
    await expect(read()).resolves.toEqual({ allowed: false, reason: "subscription_required" });
  });

  it.each(["hostedGroupSponsorshipAuthorization", "hostedUsageCreditPurchase"] as const)(
    "does not grant group access when %s is unavailable", async (model) => {
      mocks.gate.mockResolvedValue({ allowed: true, allowanceSource: "thread_container" });
      prisma[model].findFirst.mockRejectedValue(new Error("unavailable"));
      await expect(read()).rejects.toThrow("unavailable");
    },
  );

  it("does not grant group access when the owner read is unavailable", async () => {
    mocks.gate.mockResolvedValue({ allowed: true, allowanceSource: "thread_container" });
    prisma.hostedThreadContainer.findUnique.mockRejectedValue(new Error("unavailable"));
    await expect(read()).rejects.toThrow("unavailable");
    expect(prisma.hostedGroupSponsorshipAuthorization.findFirst).not.toHaveBeenCalled();
  });

  it.each(["direct_starter", "direct_paid_member_plan", "family_sponsored_plan", "thread_container"])(
    "preserves inactive, suspended, and exhausted %s denials", async (allowanceSource) => {
      mocks.gate.mockResolvedValue({ allowed: false, allowanceSource });
      await expect(read()).resolves.toEqual({ allowed: false, reason: "usage_unavailable" });
      expect(prisma.hostedGroupSponsorshipAuthorization.findFirst).not.toHaveBeenCalled();
      expect(prisma.hostedUsageCreditPurchase.findFirst).not.toHaveBeenCalled();
    },
  );

  it("rechecks access after subscribing and after falling back to Starter", async () => {
    mocks.gate.mockResolvedValueOnce({ allowed: true, allowanceSource: "direct_starter" })
      .mockResolvedValueOnce({ allowed: true, allowanceSource: "direct_paid_member_plan" })
      .mockResolvedValueOnce({ allowed: true, allowanceSource: "direct_starter" });
    await expect(read()).resolves.toMatchObject({ allowed: false });
    await expect(read()).resolves.toMatchObject({ allowed: true });
    await expect(read()).resolves.toMatchObject({ allowed: false });
  });

  it("does not grant access when the canonical usage gate fails", async () => {
    mocks.gate.mockRejectedValue(new Error("unavailable"));
    await expect(read()).rejects.toThrow("unavailable");
  });

  it("allows a lapsed personal member spending remaining fulfilled paid usage credits", async () => {
    mocks.gate.mockResolvedValue({
      allowed: true,
      allowanceSource: "direct_starter",
      creditOnly: true,
      usageCreditBalanceUsdMicros: 5_000_000n,
    });
    prisma.hostedUsageCreditPurchase.findFirst.mockResolvedValue({ id: "purchase_lapsed_paid" });
    await expect(read()).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(prisma.hostedUsageCreditPurchase.findFirst).toHaveBeenCalledExactlyOnceWith({
      select: { id: true },
      where: {
        beneficiaryMemberId: "member_synthetic",
        status: "fulfilled",
        paidAt: { not: null },
        remainingCreditUsdMicros: { gt: 0n },
      },
    });
  });

  it("denies a lapsed personal member with only leftover Starter or ops credit", async () => {
    mocks.gate.mockResolvedValue({
      allowed: true,
      allowanceSource: "direct_starter",
      creditOnly: true,
      usageCreditBalanceUsdMicros: 4_500_000n,
    });
    await expect(read()).resolves.toEqual({ allowed: false, reason: "subscription_required" });
  });

  it("checks paid group funding against the resolved game allowance beneficiary", async () => {
    mocks.gate.mockResolvedValue({
      allowed: true,
      allowanceBeneficiaryMemberId: "member_primary_game_room",
      allowanceSource: "thread_container",
    });
    prisma.hostedGroupSponsorshipAuthorization.findFirst.mockResolvedValue({ id: "sponsorship_primary" });
    await expect(read()).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(prisma.hostedThreadContainer.findUnique).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { memberId: "member_primary_game_room" } }),
    );
    expect(prisma.hostedGroupSponsorshipAuthorization.findFirst).toHaveBeenCalledExactlyOnceWith({
      select: { id: true },
      where: { beneficiaryMemberId: "member_primary_game_room", status: "active" },
    });
  });

  it("distinguishes exhausted paid funding from exhausted Starter when allowExhaustedUsage is set", async () => {
    mocks.gate.mockResolvedValueOnce({
      allowed: false,
      allowanceSource: "direct_paid_member_plan",
      reason: "ai_usage_limit_exceeded",
      remainingUsdMicros: 0n,
    }).mockResolvedValueOnce({
      allowed: false,
      allowanceSource: "direct_starter",
      reason: "ai_usage_limit_exceeded",
      remainingUsdMicros: 0n,
    });
    await expect(readHostedPaidCapabilityAccess({
      allowExhaustedUsage: true,
      memberId: "member_synthetic",
      prisma: prisma as never,
    })).resolves.toMatchObject({ allowed: true, reason: "allowed" });
    await expect(readHostedPaidCapabilityAccess({
      allowExhaustedUsage: true,
      memberId: "member_synthetic",
      prisma: prisma as never,
    })).resolves.toMatchObject({ allowed: false, reason: "subscription_required" });
  });
});
