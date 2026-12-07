import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HostedNativeMemberAuth } from "../src/lib/better-auth/native-auth";
import type { SocialRow } from "../src/lib/health-notifications/social";

const mocks = vi.hoisted(() => ({
  assertBrowserVaultMemberAuthority: vi.fn(),
  assertGameMemberAuthCurrentTx: vi.fn(),
  assertPrivateHealthAuthority: vi.fn(),
  executeRaw: vi.fn(),
  gameFindMany: vi.fn(),
  gameProfileFindMany: vi.fn(),
  gameProfileFindUnique: vi.fn(),
  gameTicketFindMany: vi.fn(),
  healthNotificationReadFindUnique: vi.fn(),
  openGameTexts: vi.fn(),
  ownEvents: vi.fn(),
  readGameVerifiedContacts: vi.fn(),
  socialRows: vi.fn(),
  verifiedGameContactKeys: vi.fn(),
  workingFactor: vi.fn(),
}));

vi.mock("../src/lib/browser-vault/authority", () => ({
  assertBrowserVaultMemberAuthority: mocks.assertBrowserVaultMemberAuthority,
}));
vi.mock("../src/lib/game/audience", () => ({
  readGameVerifiedContacts: mocks.readGameVerifiedContacts,
  verifiedGameContactKeys: mocks.verifiedGameContactKeys,
}));
vi.mock("../src/lib/game/crypto", () => ({
  openGameTexts: mocks.openGameTexts,
}));
vi.mock("../src/lib/game/http/auth", () => ({
  assertGameMemberAuthCurrentTx: mocks.assertGameMemberAuthCurrentTx,
}));
vi.mock("../src/lib/health-profile/storage", () => ({
  workingFactor: mocks.workingFactor,
}));
vi.mock("../src/lib/health-wins/flag", () => ({
  isHealthEnabled: () => true,
}));
vi.mock("../src/lib/health-wins/input-authority", () => ({
  assertPrivateHealthAuthority: mocks.assertPrivateHealthAuthority,
  withInputAuthority: async (_assert: () => Promise<void>, run: () => Promise<unknown>) => run(),
}));
vi.mock("../src/lib/health-notifications/private", () => ({
  ownEvents: mocks.ownEvents,
}));
vi.mock("../src/lib/health-notifications/social", () => ({
  socialRows: mocks.socialRows,
}));
vi.mock("../src/lib/prisma", () => ({
  getPrisma: () => ({
    $transaction: async <T>(fn: (tx: { $executeRaw: typeof mocks.executeRaw }) => Promise<T>) =>
      fn({ $executeRaw: mocks.executeRaw }),
    game: { findMany: mocks.gameFindMany },
    gameProfile: {
      findMany: mocks.gameProfileFindMany,
      findUnique: mocks.gameProfileFindUnique,
    },
    gameTicket: { findMany: mocks.gameTicketFindMany },
    healthNotificationRead: { findUnique: mocks.healthNotificationReadFindUnique },
  }),
}));

import { advanceMark, readNotifications } from "../src/lib/health-notifications/read";

const memberId = "synthetic-owner";
const fixtureNow = new Date("2026-12-06T20:00:00.000Z");
const auth: HostedNativeMemberAuth = {
  kind: "better-auth",
  credential: "opaque-fixture",
  sessionId: "synthetic-session",
  member: { id: memberId, billingStatus: "active", createdAt: fixtureNow, updatedAt: fixtureNow, suspendedAt: null },
  proof: {
    credentialDigest: Buffer.alloc(32),
    expiresAt: fixtureNow,
    row: {
      id: "synthetic-session",
      memberId,
      model: "session",
      expiresAt: fixtureNow,
      createdAt: fixtureNow,
      updatedAt: fixtureNow,
      lookupKey: null,
      secondaryLookupKey: null,
      payloadEncrypted: "sealed-fixture",
    },
  },
};
const units = "us" as const;
const signal = new AbortController().signal;

describe("health notifications read and seen mark", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.assertBrowserVaultMemberAuthority.mockResolvedValue(undefined);
    mocks.assertGameMemberAuthCurrentTx.mockResolvedValue(undefined);
    mocks.assertPrivateHealthAuthority.mockResolvedValue(undefined);
    mocks.executeRaw.mockResolvedValue(1);
    mocks.gameFindMany.mockResolvedValue([]);
    mocks.gameProfileFindMany.mockResolvedValue([]);
    mocks.gameProfileFindUnique.mockResolvedValue({ timeZone: "America/New_York" });
    mocks.gameTicketFindMany.mockResolvedValue([]);
    mocks.healthNotificationReadFindUnique.mockResolvedValue(null);
    mocks.openGameTexts.mockResolvedValue([]);
    mocks.ownEvents.mockResolvedValue([]);
    mocks.readGameVerifiedContacts.mockResolvedValue([]);
    mocks.socialRows.mockResolvedValue([]);
    mocks.verifiedGameContactKeys.mockResolvedValue([]);
    mocks.workingFactor.mockReturnValue(undefined);
  });

  it("drops workingOnCheer rows with unknown factors in both countOnly and list modes", async () => {
    const unknownRow: SocialRow = {
      kind: "workingOnCheer",
      id: "workingOnCheer:stale-factor:2026-12-06",
      target: "stale-factor-lookup",
      at: new Date("2026-12-06T20:00:00.204Z"),
      actors: ["synthetic-peer"],
      count: 1,
      owed: null,
    };
    mocks.socialRows.mockResolvedValue([unknownRow]);
    mocks.workingFactor.mockReturnValue(undefined);

    expect(await readNotifications(auth, signal, units, true)).toEqual({ unread: 0 });
    expect(await readNotifications(auth, signal, units, false)).toEqual({
      unread: 0,
      highlights: [],
      items: [],
    });
    expect(mocks.gameProfileFindMany).not.toHaveBeenCalled();
  });

  it("excludes rows dropped by socialNote from list unread without losing overflow counts past 80", async () => {
    const mark = new Date("2026-12-06T19:00:00.000Z");
    mocks.healthNotificationReadFindUnique.mockResolvedValue({ through: mark });

    // A brand-new row arriving during decryption has no hydrated actor in `people`;
    // list mode must neither render it nor count it as unread alongside older read rows.
    const olderRead: SocialRow = {
      kind: "cheer",
      id: "cheer:post-old:2026-12-06",
      target: "post-old",
      at: new Date("2026-12-06T18:00:00.000Z"),
      actors: ["peer-old"],
      count: 1,
      owed: null,
    };
    const racingNew: SocialRow = {
      kind: "cheer",
      id: "cheer:post-new:2026-12-06",
      target: "post-new",
      at: new Date("2026-12-06T20:00:00.000Z"),
      actors: ["peer-new"],
      count: 1,
      owed: null,
    };
    mocks.socialRows.mockResolvedValueOnce([olderRead]).mockResolvedValueOnce([racingNew, olderRead]);
    mocks.gameProfileFindMany.mockResolvedValue([
      { memberId: "peer-old", firstNameEncrypted: "enc-old", photoKey: null },
    ]);
    mocks.openGameTexts.mockResolvedValue(["Ava"]);

    const raced = await readNotifications(auth, signal, units, false);
    expect(raced).toMatchObject({
      unread: 0,
      items: [expect.objectContaining({ id: olderRead.id })],
    });

    // A challenge whose invite token fails to open is dropped from both items and unread.
    const unreadableInvite: SocialRow = {
      kind: "challenge",
      id: "challenge:gam-1",
      target: "gam-1",
      at: new Date("2026-12-06T20:05:00.000Z"),
      actors: ["peer-old"],
      count: 1,
      owed: null,
    };
    mocks.socialRows.mockResolvedValue([unreadableInvite]);
    mocks.gameFindMany.mockResolvedValue([
      { id: "gam-1", wordsOwnerMemberId: "peer-old", inviteTokenEncrypted: "enc-token" },
    ]);
    mocks.openGameTexts.mockImplementation(async (entries: Array<{ field: string }>) =>
      entries.map(entry => (entry.field === "invite_token" ? null : "Ava")),
    );

    const inviteResult = await readNotifications(auth, signal, units, false);
    expect(inviteResult).toEqual({ unread: 0, highlights: [], items: [] });

    // Overflow unread rows beyond the 80-item page stay counted up to 99.
    const many: SocialRow[] = Array.from({ length: 82 }, (_, i) => ({
      kind: "cheer",
      id: `cheer:post-${i}:2026-12-06`,
      target: `post-${i}`,
      at: new Date(mark.getTime() + (82 - i) * 1000),
      actors: ["peer-old"],
      count: 1,
      owed: null,
    }));
    mocks.socialRows.mockResolvedValue(many);
    mocks.gameFindMany.mockResolvedValue([]);
    mocks.openGameTexts.mockImplementation(async (entries: Array<{ field: string }>) =>
      entries.map(() => "Ava"),
    );

    const overflow = await readNotifications(auth, signal, units, false);
    expect(overflow).toMatchObject({ unread: 82 });
    expect("items" in overflow ? overflow.items : undefined).toHaveLength(80);
  });

  it("caps advanceMark against the greater of statement_timestamp() and the web host clock", async () => {
    const before = Date.now();
    const through = new Date("2026-12-06T20:00:00.204Z");
    await advanceMark(auth, through);
    const after = Date.now();

    expect(mocks.executeRaw).toHaveBeenCalledOnce();
    const [strings, memberArg, throughArg, ceilingArg] = mocks.executeRaw.mock.calls[0] as [
      TemplateStringsArray,
      string,
      Date,
      Date,
    ];
    expect(strings.join("?")).toContain("least(?::timestamptz, greatest(statement_timestamp(), ?::timestamptz))");
    expect(memberArg).toBe("synthetic-owner");
    expect(throughArg).toBe(through);
    expect(ceilingArg).toBeInstanceOf(Date);
    expect(ceilingArg.getTime()).toBeGreaterThanOrEqual(before);
    expect(ceilingArg.getTime()).toBeLessThanOrEqual(after);
  });
});
