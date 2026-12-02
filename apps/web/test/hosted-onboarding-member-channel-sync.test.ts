import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HostedMemberSnapshot } from "@/src/lib/hosted-onboarding/hosted-member-store";

const mocks = vi.hoisted(() => ({
  lockHostedMemberRow: vi.fn(),
  readHostedMemberEmailAuthorization: vi.fn(),
  readHostedMemberSnapshot: vi.fn(),
  appendHostedMailboxEnvelopeTx: vi.fn(),
}));

// The row fixtures do not execute Prisma relation filters. Preserve their
// state-based access decisions; the PostgreSQL proof covers the boolean query.
vi.mock("@/src/lib/hosted-onboarding/member-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/hosted-onboarding/member-access")>();
  return {
    ...actual,
    readActiveHostedMemberAccess: async (
      input: Parameters<typeof actual.readActiveHostedMemberAccess>[0],
    ) => await actual.readActiveHostedMemberAccessState(input) !== null,
  };
});

vi.mock("@/src/lib/hosted-mailbox/store", () => ({
  appendHostedMailboxEnvelopeTx: mocks.appendHostedMailboxEnvelopeTx,
}));

vi.mock("@/src/lib/hosted-onboarding/hosted-member-store", async () => {
  const actual = await vi.importActual<
    typeof import("@/src/lib/hosted-onboarding/hosted-member-store")
  >("@/src/lib/hosted-onboarding/hosted-member-store");

  return {
    ...actual,
    readHostedMemberEmailAuthorization: mocks.readHostedMemberEmailAuthorization,
    readHostedMemberSnapshot: mocks.readHostedMemberSnapshot,
  };
});

vi.mock("@/src/lib/hosted-onboarding/shared", async () => {
  const actual = await vi.importActual<
    typeof import("@/src/lib/hosted-onboarding/shared")
  >("@/src/lib/hosted-onboarding/shared");

  return {
    ...actual,
    lockHostedMemberRow: mocks.lockHostedMemberRow,
  };
});

import {
  enqueueHostedMemberChannelsUpdatedForActiveMemberTx,
} from "@/src/lib/hosted-onboarding/member-channel-sync";

describe("hosted onboarding member channel sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lockHostedMemberRow.mockResolvedValue(undefined);
    mocks.readHostedMemberEmailAuthorization.mockResolvedValue(null);
    mocks.readHostedMemberSnapshot.mockResolvedValue(makeMemberSnapshot());
    mocks.appendHostedMailboxEnvelopeTx.mockResolvedValue({
      item: { id: "mailbox_member_channels_1" },
    });
  });

  it("skips active channel dispatch when the current locked member is not active", async () => {
    const tx = {
      hostedMember: {
        findUnique: vi.fn(async ({ where }: { where: { OR?: unknown } }) => where.OR ? null : ({
          accountGroupMemberships: [],
          billingStatus: "incomplete",
          suspendedAt: null,
          threadContainer: null,
        })),
      },
      label: "test-prisma-tx",
    };
    mocks.readHostedMemberSnapshot.mockResolvedValue({
      ...makeMemberSnapshot(),
      core: {
        ...makeMemberSnapshot().core,
        billingStatus: "incomplete",
      },
    });

    await expect(
      enqueueHostedMemberChannelsUpdatedForActiveMemberTx({
        memberId: "member_123",
        occurredAt: "2026-04-15T00:00:00.000Z",
        prisma: tx as never,
        sourceType: "settings.phone.sync",
      }),
    ).resolves.toBeNull();

    expect(mocks.lockHostedMemberRow).toHaveBeenCalledWith(tx, "member_123");
    expect(mocks.readHostedMemberEmailAuthorization).not.toHaveBeenCalled();
    expect(mocks.appendHostedMailboxEnvelopeTx).not.toHaveBeenCalled();
  });

  it("derives channel snapshots for sponsored Family members", async () => {
    const tx = {
      hostedMember: {
        findUnique: vi.fn(async () => ({
          accountGroupMemberships: [
            {
              group: {
                billingStatus: "active",
                suspendedAt: null,
              },
              status: "active",
            },
          ],
          billingStatus: "not_started",
          suspendedAt: null,
          threadContainer: null,
        })),
      },
      label: "test-prisma-tx",
    };
    mocks.readHostedMemberSnapshot.mockResolvedValue({
      ...makeMemberSnapshot(),
      core: {
        ...makeMemberSnapshot().core,
        billingStatus: "not_started",
      },
    });

    mocks.appendHostedMailboxEnvelopeTx.mockResolvedValue({
      duplicate: true,
      item: { id: "mailbox_existing" },
    });

    await expect(
      enqueueHostedMemberChannelsUpdatedForActiveMemberTx({
        memberId: "member_123",
        occurredAt: "2026-04-15T00:00:00.000Z",
        prisma: tx as never,
        sourceType: "settings.telegram.sync",
      }),
    ).resolves.toEqual({
      mailboxItemId: "mailbox_existing",
    });

    expect(mocks.lockHostedMemberRow).toHaveBeenCalledWith(tx, "member_123");
    expect(mocks.readHostedMemberEmailAuthorization).toHaveBeenCalledWith({ memberId: "member_123", prisma: tx });
    expect(tx.hostedMember.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "member_123",
      },
    }));
    expect(mocks.appendHostedMailboxEnvelopeTx).toHaveBeenCalledWith({
      envelope: expect.objectContaining({
        memberChannels: { email: false, linq: true, telegram: true },
        kind: "member.channels.updated",
        userId: "member_123",
      }),
      tx,
    });
  });
});

function makeMemberSnapshot(): HostedMemberSnapshot {
  return {
    billingRef: null,
    core: {
      billingStatus: "active",
      createdAt: new Date("2026-04-12T00:00:00.000Z"),
      id: "member_123",
      suspendedAt: null,
      updatedAt: new Date("2026-04-12T00:00:00.000Z"),
    },
    identity: {
      maskedPhoneNumberHint: "*** 0001",
      memberId: "member_123",
      phoneLookupKey: "hbidx:phone:v1:lookup",
      phoneNumber: "+15550100001",
      phoneNumberVerifiedAt: new Date("2026-04-12T00:00:00.000Z"),
      signupPhoneNumber: null,


    },
    routing: {
      linqChatId: null,
      linqHomeLineAssignedAt: null,
      linqRecipientPhone: null,
      memberId: "member_123",
      pendingLinqChatId: null,
      pendingLinqParticipantContact: null,
      pendingLinqRecipientPhone: null,
      telegramThreadId: "telegram_user_123:business:biz-42:dm-topic:9",
      telegramUserId: "telegram_user_123",
      telegramUserLookupKey: "telegram_lookup_123",
    },
  };
}
