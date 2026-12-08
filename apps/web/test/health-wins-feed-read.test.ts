import { beforeEach, expect, it, vi } from "vitest";
import type { HostedNativeMemberAuth } from "../src/lib/better-auth/native-auth";
import { readHealthFeed } from "../src/lib/health-wins/read";

const m = vi.hoisted(() => ({
  page: vi.fn(), current: vi.fn(), transaction: vi.fn(), fence: vi.fn(),
  sign: vi.fn(), amounts: vi.fn(), texts: vi.fn(),
}));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({ $queryRaw: m.page, $transaction: m.transaction }) }));
vi.mock("@/src/lib/game/http/auth", () => ({ assertGameMemberAuthCurrentForRead: m.fence }));
vi.mock("@/src/lib/game/crypto", () => ({ openGameTexts: async () => [null] }));
vi.mock("@/src/lib/health-wins/crypto", () => ({ openHealthPostPageTexts: m.texts }));
vi.mock("@/src/lib/health-time/recording-amounts", () => ({ readRecordingAmounts: m.amounts }));
vi.mock("@/src/lib/private-images", () => ({ signedPrivateImage: m.sign }));

const memberId = "feed-owner";
const now = new Date("2026-03-04T12:00:00Z");
const auth: HostedNativeMemberAuth = {
  kind: "better-auth", credential: "opaque-fixture", sessionId: "feed-session",
  member: { id: memberId, billingStatus: "active", createdAt: now, updatedAt: now, suspendedAt: null },
  proof: { credentialDigest: Buffer.alloc(32), expiresAt: now, row: {
    id: "feed-session", memberId, model: "session", expiresAt: now, createdAt: now, updatedAt: now,
    lookupKey: null, secondaryLookupKey: null, payloadEncrypted: "sealed-fixture",
  } },
};
const post = { authorMemberId: memberId, id: "feed-post", activityId: "activity-a", receiptOnly: false,
  version: 1, createdAt: now, captionEncrypted: null, cardsEncrypted: [], firstNameEncrypted: null, photoKey: null,
  cheered: false, attachmentId: "attachment", photoImageKey: "image-key", paintingId: null };
beforeEach(() => {
  vi.resetAllMocks();
  m.page.mockResolvedValue([post]);
  m.texts.mockResolvedValue([]);
  m.sign.mockResolvedValue(null);
  m.transaction.mockImplementation(run => run({ $queryRaw: m.current }));
  m.amounts.mockResolvedValue(new Map([["activity-a", 12]]));
});

it.each([["activity-a", true], ["replacement", false], [null, false]])(
  "checks the recorded activity once after concurrent opens and signing (%s)", async (activityId, matches) => {
    let release = () => {};
    m.texts.mockReturnValue(new Promise(resolve => { release = () => resolve([]); }));
    m.current.mockResolvedValue([{ ...post, activityId }]);
    const read = readHealthFeed(auth, { delivery: "signed" });
    await vi.waitFor(() => expect(m.amounts).toHaveBeenCalledExactlyOnceWith(auth, ["activity-a"]));
    expect(m.sign).toHaveBeenCalledExactlyOnceWith(memberId, "image-key", "photo", 2000);
    expect(m.fence).not.toHaveBeenCalled();
    release();
    const { posts } = await read;
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject(matches ? { time: { amount: 12 } } : { id: post.id });
    if (!matches) expect(posts[0]).not.toHaveProperty("time");
    expect(m.transaction).toHaveBeenCalledOnce();
    expect(m.fence).toHaveBeenCalledOnce();
    expect(m.current).toHaveBeenCalledOnce();
  },
);
