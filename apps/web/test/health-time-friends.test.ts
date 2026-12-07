import { expect, it, vi } from "vitest";
import { prepareFriendTimeDays } from "../src/lib/health-time/friends";
import type { HostedNativeMemberAuth } from "../src/lib/better-auth/native-auth";

const m = vi.hoisted(() => ({ owners: vi.fn(), receipts: vi.fn(), audience: vi.fn(), rooms: vi.fn(), cohort: vi.fn() }));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({
  $transaction: (run: (tx: object) => Promise<unknown>) => run({ $queryRaw: m.audience }), hostedMember: { findMany: m.owners },
}) }));
vi.mock("@/src/lib/game/progress/friend-cohort", () => ({ friendCohortIds: m.cohort }));
vi.mock("@/src/lib/game/progress/friend-sharing", () => ({ readFriendRooms: m.rooms }));
vi.mock("@/src/lib/browser-vault/authority", () => ({ assertBrowserVaultMemberAuthority: vi.fn() }));
vi.mock("@/src/lib/game/http/auth", () => ({ assertGameMemberAuthCurrentForRead: vi.fn() }));
vi.mock("@/src/lib/health-time/receipt", () => ({ openTimeReceipts: m.receipts }));

it("opens four owners at once and excludes a revoked owner at disclosure", async () => {
  const date = new Date("2026-03-04");
  const memberId = "time-viewer";
  const auth: HostedNativeMemberAuth = {
    kind: "better-auth", member: { id: memberId, createdAt: date, updatedAt: date, suspendedAt: null, billingStatus: "active" },
    credential: "fixture", sessionId: "session", proof: { expiresAt: date, credentialDigest: Buffer.alloc(32),
      row: { id: "session", memberId, model: "session", createdAt: date, updatedAt: date, expiresAt: date,
        payloadEncrypted: "fixture", lookupKey: null, secondaryLookupKey: null } },
  };
  const ids = Array.from({ length: 9 }, (_, i) => "time-friend-" + i);
  m.cohort.mockResolvedValue({ ids });
  m.rooms.mockResolvedValue(ids.map(otherMemberId => ({ otherMemberId })));
  m.audience.mockResolvedValueOnce(ids.map(id => ({ id }))).mockResolvedValueOnce(ids.slice(1).map(id => ({ id })));
  m.owners.mockResolvedValue(ids.map(id => ({ id, healthTimeEntries: [{}] })));
  let active = 0, peak = 0;
  m.receipts.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await new Promise<void>(resolve => setImmediate(resolve));
    active--;
    return [{ kind: "occurrence", day: "2026-03-04", standard: [0, 14] }];
  });
  const disclose = await prepareFriendTimeDays(auth, ids, { to: "2026-03-04" }, new AbortController().signal);
  const { days } = await disclose();
  expect(peak).toBe(4);
  expect(m.receipts).toHaveBeenCalledTimes(ids.length);
  expect(days.get(ids[0])).toBeNull();
  expect(days.get(ids[1])).toEqual([{ date: "2026-03-04", amount: 14 }]);
});
