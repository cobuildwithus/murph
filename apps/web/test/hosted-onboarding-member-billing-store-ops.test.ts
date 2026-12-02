import { describe, expect, it, vi } from "vitest";

import {
  assertNoHostedDirectSubscriptionStripeEffectTx,
  assertHostedStripeEffectClaimAbsent,
} from "@/src/lib/hosted-onboarding/hosted-member-billing-store";

describe("hosted Stripe effect compatibility fence", () => {
  it("allows only an absent future claim and rejects every persisted claim", () => {
    expect(() => assertHostedStripeEffectClaimAbsent(null)).not.toThrow();
    expect(() => assertHostedStripeEffectClaimAbsent(undefined)).not.toThrow();
    for (const claimId of ["", "opaque-future-claim"]) {
      expect(() => assertHostedStripeEffectClaimAbsent(claimId))
        .toThrow(expect.objectContaining({
          code: "HOSTED_STRIPE_EFFECT_PENDING",
          httpStatus: 409,
          retryable: true,
        }));
    }
  });

  it("blocks an owner-group claim for the exact direct subscription until terminal removal", async () => {
    const memberFindUnique = vi.fn().mockResolvedValue(null);
    const familyFindFirst = vi.fn()
      .mockResolvedValueOnce({ stripeEffectClaimId: "opaque-family-conversion" })
      .mockResolvedValueOnce(null);
    const tx = {
      hostedAccountGroupBillingRef: { findFirst: familyFindFirst },
      hostedMemberBillingRef: { findUnique: memberFindUnique },
    };

    await expect(assertNoHostedDirectSubscriptionStripeEffectTx({
      memberId: "member_123",
      stripeSubscriptionId: "sub_direct_123",
      tx: tx as never,
    })).rejects.toMatchObject({
      code: "HOSTED_STRIPE_EFFECT_PENDING",
      retryable: true,
    });

    await expect(assertNoHostedDirectSubscriptionStripeEffectTx({
      memberId: "member_123",
      stripeSubscriptionId: "sub_direct_123",
      tx: tx as never,
    })).resolves.toBeUndefined();
    expect(memberFindUnique).toHaveBeenCalledTimes(2);
    expect(memberFindUnique).toHaveBeenCalledWith({
      select: { stripeEffectClaimId: true },
      where: { memberId: "member_123" },
    });
    expect(familyFindFirst).toHaveBeenCalledWith({
      select: { stripeEffectClaimId: true },
      where: {
        group: { ownerMemberId: "member_123" },
        stripeEffectClaimId: { not: null },
        stripeEffectDirectSubscriptionLookupKey: {
          in: expect.arrayContaining([expect.any(String)]),
        },
      },
    });
  });
});
