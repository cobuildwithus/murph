import { beforeEach, expect, it, vi } from "vitest";

const edge = vi.hoisted(() => ({ family: vi.fn(), prisma: vi.fn(), usage: vi.fn() }));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: edge.prisma }));
vi.mock("@/src/lib/hosted-execution/usage-allowance", async original => ({
  ...await original<typeof import("@/src/lib/hosted-execution/usage-allowance")>(),
  hasHostedFamilySponsoredPlan: edge.family,
  readHostedAiUsageGate: edge.usage,
}));
import { createHostedPhoneCall } from "@/src/lib/phone-calls/service";

const db = {
  $queryRaw: vi.fn(), $transaction: vi.fn(),
  hostedGroupSponsorshipAuthorization: { findFirst: vi.fn() },
  hostedMember: { findUnique: vi.fn() },
  hostedPhoneCall: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
  hostedThreadContainer: { findUnique: vi.fn() },
  hostedThreadContainerParticipant: { findFirst: vi.fn() },
  hostedUsageCreditPurchase: { findFirst: vi.fn() },
};
const start = vi.fn();
const input: Parameters<typeof createHostedPhoneCall>[0] = {
  memberId: "member_lapsed_fixture", originSessionId: "synthetic-session", requestKey: "synthetic-request",
  resultNotificationChannel: "linq",
  transferNumberResolver: async () => null,
  brief: { allowTransferToUser: false, goal: "Confirm opening hours.", instructions: [], shareableFacts: {},
    successCriteria: "Opening hours confirmed.", timeZone: "UTC", to: { label: "Shop", phoneNumber: "+12125550123" } },
  crypto: { encryptBrief: async () => "synthetic-ciphertext", decryptBrief: async () => input.brief,
    encryptResult: async () => { throw new Error("Unexpected result encryption"); },
    decryptResult: async () => { throw new Error("Unexpected result decryption"); } },
  notificationDestinationResolver: async () => ({ conversationShape: "direct-member", externalThreadRouteAuthority: null,
    route: { actorId: null, channel: "linq", identityId: "synthetic-line", threadId: "synthetic-thread",
      threadIsDirect: true, delivery: { kind: "thread", target: "synthetic-thread" } } }),
  runtime: { start, resolveProviderCall: vi.fn(), stopIfActive: vi.fn(), resolveTerminalUsage: vi.fn() },
};

beforeEach(() => {
  vi.resetAllMocks();
  edge.family.mockResolvedValue(false);
  edge.prisma.mockReturnValue(db);
  db.$queryRaw.mockResolvedValue([]);
  db.$transaction.mockImplementation(async (run: (tx: typeof db) => Promise<unknown>) => run(db));
  db.hostedGroupSponsorshipAuthorization.findFirst.mockResolvedValue(null);
  db.hostedMember.findUnique.mockResolvedValue({ billingStatus: "canceled", suspendedAt: null, threadContainer: null, accountGroupMemberships: [] });
  db.hostedPhoneCall.findUnique.mockResolvedValue(null);
  db.hostedPhoneCall.findFirst.mockResolvedValue(null);
  db.hostedThreadContainer.findUnique.mockResolvedValue({
    owner: { id: "owner_starter", billingStatus: "active", suspendedAt: null, billingRef: null },
  });
  db.hostedThreadContainerParticipant.findFirst.mockResolvedValue(null);
  db.hostedUsageCreditPurchase.findFirst.mockResolvedValue(null);
});

it.each(["hosted_access_inactive", "ai_usage_limit_exceeded"])("denies %s at the real reservation before persistence and provider start", async reason => {
  edge.usage.mockResolvedValue({ allowed: false, reason });
  await expect(createHostedPhoneCall(input)).rejects.toMatchObject({ code: "HOSTED_PHONE_CALL_USAGE_REQUIRED", httpStatus: 403 });
  expect(edge.usage).toHaveBeenCalledExactlyOnceWith({ memberId: input.memberId, prisma: db });
  expect(db.hostedPhoneCall.create).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled();
});

it.each([
  ["direct Starter", "direct_starter"],
  ["unpaid group container", "thread_container"],
] as const)("denies %s phone calls before persistence and provider start", async (_label, allowanceSource) => {
  db.hostedMember.findUnique.mockResolvedValue({ billingStatus: "active", suspendedAt: null, threadContainer: null, accountGroupMemberships: [] });
  edge.usage.mockResolvedValue({ allowed: true, allowanceSource });
  await expect(createHostedPhoneCall(input)).rejects.toMatchObject({ code: "HOSTED_PHONE_CALL_SUBSCRIPTION_REQUIRED", httpStatus: 403 });
  expect(db.hostedPhoneCall.create).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it.each(["direct_paid_member_plan", "family_sponsored_plan"] as const)("allows reservation for %s with usage capacity", async allowanceSource => {
  db.hostedMember.findUnique.mockResolvedValue({ billingStatus: "active", suspendedAt: null, threadContainer: null, accountGroupMemberships: [] });
  edge.usage.mockResolvedValue({ allowed: true, allowanceSource });
  db.hostedPhoneCall.create.mockRejectedValue(new Error("synthetic reservation reached"));
  await expect(createHostedPhoneCall(input)).rejects.toThrow("synthetic reservation reached");
  expect(db.hostedPhoneCall.create).toHaveBeenCalledOnce();
});

it("allows a lapsed personal member spending remaining fulfilled paid credits", async () => {
  edge.usage.mockResolvedValue({
    allowed: true,
    allowanceSource: "direct_starter",
    creditOnly: true,
  });
  db.hostedUsageCreditPurchase.findFirst.mockResolvedValue({ id: "purchase_lapsed_paid" });
  db.hostedPhoneCall.create.mockRejectedValue(new Error("synthetic reservation reached"));
  await expect(createHostedPhoneCall(input)).rejects.toThrow("synthetic reservation reached");
  expect(db.hostedPhoneCall.create).toHaveBeenCalledOnce();
});

it("admits a participant-backed group with a lapsed owner through paid-funding enforcement", async () => {
  db.hostedMember.findUnique.mockResolvedValue({
    accountGroupMemberships: [],
    billingStatus: "not_started",
    suspendedAt: null,
    threadContainer: {
      owner: { accountGroupMemberships: [], billingStatus: "canceled", suspendedAt: null },
    },
  });
  db.hostedThreadContainerParticipant.findFirst.mockResolvedValue({ participantMemberId: "member_participant" });
  edge.usage.mockResolvedValue({ allowed: true, allowanceSource: "thread_container" });

  await expect(createHostedPhoneCall(input)).rejects.toMatchObject({
    code: "HOSTED_PHONE_CALL_SUBSCRIPTION_REQUIRED",
    httpStatus: 403,
  });
  expect(db.hostedPhoneCall.create).not.toHaveBeenCalled();

  db.hostedGroupSponsorshipAuthorization.findFirst.mockResolvedValue({ id: "sponsorship_active" });
  db.hostedPhoneCall.create.mockRejectedValue(new Error("synthetic reservation reached"));
  await expect(createHostedPhoneCall(input)).rejects.toThrow("synthetic reservation reached");
  expect(db.hostedPhoneCall.create).toHaveBeenCalledOnce();
});
