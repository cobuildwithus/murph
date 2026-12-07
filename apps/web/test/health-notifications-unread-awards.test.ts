import { expect, it, vi } from "vitest";
import { ownEvents } from "../src/lib/health-notifications/private";

const m = vi.hoisted(() => ({ awards: vi.fn(), open: vi.fn() }));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({
  healthWinSet: { findFirst: async () => null }, gameProgressAward: { findMany: m.awards },
}) }));
vi.mock("@/src/lib/health-you/read", () => ({ cachedAgeChange: async () => null }));
vi.mock("@/src/lib/game/progress/crypto", () => ({ openProgressMany: m.open }));

it("applies the shared 99-row window before removing seen awards from the private count", async () => {
  const now = new Date("2026-02-12T10:00:00Z");
  const rows = Array.from({ length: 99 }, (_, i) => ({
    lookup: String(i), earnedOn: now, createdAt: now, seenAt: i ? now : null, dataEncrypted: "fixture",
  }));
  m.awards.mockResolvedValue(rows);
  m.open.mockResolvedValue([{ kind: "friend" }]);
  await ownEvents("count-owner", "UTC", now, now, new AbortController().signal, "us", true);
  expect(m.awards.mock.calls[0][0]).toMatchObject({ take: 99 });
  expect(m.awards.mock.calls[0][0].where).not.toHaveProperty("seenAt");
  expect(m.open.mock.calls[0][0]).toEqual([expect.objectContaining({ rowId: "0" })]);
});
