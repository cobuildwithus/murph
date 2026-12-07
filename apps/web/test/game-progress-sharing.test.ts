import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  roomGames: vi.fn(), groups: vi.fn(), containers: vi.fn(), shares: vi.fn(),
  transaction: vi.fn(), audience: vi.fn(), add: vi.fn(), current: vi.fn(), blocked: vi.fn(),
  after: vi.fn(), game: vi.fn(), route: vi.fn(), finish: vi.fn(), verified: vi.fn(),
}));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: mocks.after }));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({ $transaction: mocks.transaction, game: { findMany: mocks.roomGames },
  hostedGroup: { findMany: mocks.groups }, hostedThreadContainer: { findMany: mocks.containers }, hostedVaultShare: { findMany: mocks.shares } }) }));
vi.mock("@/src/lib/game/http/auth", () => ({ requireGameMemberAuth: async () => ({ member: { id: "ava" } }),
  assertGameMemberAuthCurrentTx: mocks.current }));
vi.mock("@/src/lib/hosted-groups/group-store", () => ({ addHostedGroupPairBoardSharingTx: mocks.add, lockHostedGroupRow: vi.fn() }));
vi.mock("@/src/lib/hosted-groups/join-post-commit", () => ({ finishHostedGroupJoin: mocks.finish }));
vi.mock("@/src/lib/hosted-routing/thread-route-store", () => ({ readHostedThreadRouteByThreadIdentity: mocks.route }));
vi.mock("@/src/lib/game/blocks", () => ({ lockGamePair: vi.fn() }));
vi.mock("@/src/lib/game/chat-membership", async original => ({
  ...await original<typeof import("@/src/lib/game/chat-membership")>(), readGameChatAudience: mocks.audience, hasGameChatRestriction: mocks.blocked,
}));
vi.mock("@/src/lib/game/audience", () => ({ verifiedGameContactKeys: mocks.verified }));
import { requireGameMemberAuth } from "@/src/lib/game/http/auth";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { readFriendRooms, shareWithFriends, type FriendRoom } from "@/src/lib/game/progress/friend-sharing";

const people = [
  { memberId: "leo", firstName: "Leo", avatarUrl: null },
  { memberId: "sam", firstName: "Sam", avatarUrl: null },
];
const rooms: FriendRoom[] = people.map(person => ({ gameId: `game-${person.memberId}`, groupId: `group-${person.memberId}`,
  runtimeMemberId: `room-${person.memberId}`, otherMemberId: person.memberId, membershipId: "membership", shared: ["sleep"] }));
const request = new Request("https://example.test/progress/friends/sharing");
async function run(overrides: Partial<Parameters<typeof shareWithFriends>[0]> = {}) {
  return shareWithFriends({ auth: await requireGameMemberAuth(request), body: { metrics: ["steps", "sleep"], share: true, audience: ["leo", "sam"] },
    rooms, audience: people, ...overrides });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockImplementation(run => run({ game: { findFirst: mocks.game }, $executeRaw: vi.fn() }));
  mocks.audience.mockImplementation((room: string) => Promise.resolve({ threadId: room,
    contacts: [{}, {}], memberIds: ["ava", room.slice(5)] }));
  mocks.route.mockImplementation(({ threadId }: { threadId: string }) => Promise.resolve({ containerMemberId: threadId }));
  mocks.game.mockImplementation(({ where }) => {
    const other = where.AND[1].players.some.memberId;
    return Promise.resolve({ id: `game-${other}`, chatContainerMemberId: `room-${other}` });
  });
  mocks.add.mockResolvedValue({ membershipId: "membership" });
  mocks.blocked.mockResolvedValue(false);
  mocks.verified.mockResolvedValue(["synthetic-key"]);
});

it("checks every provider pair, commits additive grants and reports the exact audience", async () => {
  const revision = "a".repeat(64);
  expect(await run({ body: { share: true, metrics: ["steps", "sleep"], audience: ["leo", "sam"],
    expectedSharingRevisions: { leo: revision } } })).toEqual({ ok: true, sharedWith: people.map(person => ({ ...person, metrics: ["steps", "sleep"] })) });
  expect(mocks.finish).not.toHaveBeenCalled();
  expect(mocks.after).toHaveBeenCalledTimes(2);
  for (const [wake] of mocks.after.mock.calls) await wake();
  expect(mocks.finish).toHaveBeenCalledTimes(2);
  expect(mocks.audience).toHaveBeenCalledTimes(2);
  expect(mocks.current).toHaveBeenCalledTimes(2);
  expect(mocks.add).toHaveBeenCalledTimes(2);
  expect(mocks.add).toHaveBeenCalledWith(expect.objectContaining({ memberId: "ava", otherMemberId: "leo", metrics: ["steps", "sleep"], expectedSharingRevision: revision }));
});

it("does not grant a newly discovered person who was absent from the consent prompt", async () => {
  await expect(run({ body: { metrics: ["steps"], share: true, audience: ["leo"] } })).rejects.toMatchObject({ code: "PROGRESS_SHARING_AUDIENCE_CHANGED" });
  expect(mocks.audience).not.toHaveBeenCalled();
  expect(mocks.add).not.toHaveBeenCalled();
});

it("refuses a third human before any grant, even for an existing membership", async () => {
  mocks.audience.mockResolvedValueOnce({ threadId: "room-leo", contacts: [{}, {}, {}], memberIds: ["ava", "leo", "maya"] });
  await expect(run()).rejects.toMatchObject({ code: "PROGRESS_SHARING_AUDIENCE_CHANGED", details: { sharedWith: [] } });
  expect(mocks.add).not.toHaveBeenCalled();
});

it.each(["block", "game departed", "session revoked"])("rechecks %s inside the granting transaction", async changed => {
  if (changed === "block") mocks.blocked.mockResolvedValueOnce(true);
  if (changed === "game departed") mocks.game.mockResolvedValueOnce(null);
  if (changed === "session revoked") mocks.current.mockRejectedValueOnce(hostedOnboardingError({
    code: "UNAUTHENTICATED", httpStatus: 401, message: "Sign in to continue." }));
  await expect(run()).rejects.toMatchObject({ details: { sharedWith: [] } });
  expect(mocks.add).not.toHaveBeenCalled();
});

it("returns the first committed outcome when a later room fails", async () => {
  mocks.add.mockResolvedValueOnce({ membershipId: "membership" }).mockRejectedValueOnce(new Error("Synthetic provider failure."));
  expect(await run()).toEqual({ ok: true, partial: true, sharedWith: [{ ...people[0], metrics: ["steps", "sleep"] }] });
  expect(mocks.transaction).toHaveBeenCalledTimes(2);
});

it("declining makes no mutations and reports only existing grants", async () => {
  expect(await run({ body: { metrics: ["steps", "sleep"], share: false, audience: ["leo", "sam"] } })).toEqual({ ok: true,
    sharedWith: people.map(person => ({ ...person, metrics: ["sleep"] })) });
  expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.audience).not.toHaveBeenCalled();
});

it("rechecks verified contact identity before sharing", async () => {
  mocks.verified.mockResolvedValueOnce([]);
  await expect(run()).rejects.toMatchObject({ code: "PROGRESS_SHARING_AUDIENCE_CHANGED", details: { sharedWith: [] } });
  expect(mocks.add).not.toHaveBeenCalled();
});

it("processes the 500-room maximum sequentially and proves every recipient", async () => {
  const audience = Array.from({ length: 500 }, (_, index) => ({ memberId: `friend-${index}`, firstName: "Leo", avatarUrl: null }));
  const maximumRooms: FriendRoom[] = audience.map(person => ({ ...rooms[0], gameId: `game-${person.memberId}`,
    groupId: `group-${person.memberId}`, runtimeMemberId: `room-${person.memberId}`, otherMemberId: person.memberId }));
  let active = 0, peak = 0;
  mocks.transaction.mockImplementation(async run => {
    peak = Math.max(peak, ++active);
    const result = await run({ game: { findFirst: mocks.game }, $executeRaw: vi.fn() });
    active--; return result;
  });
  const result = await run({ rooms: maximumRooms, audience, body: { metrics: ["steps"], share: true, audience: audience.map(person => person.memberId) } });
  expect(result.sharedWith).toHaveLength(500);
  expect(mocks.audience).toHaveBeenCalledTimes(500);
  expect(mocks.transaction).toHaveBeenCalledTimes(500);
  expect(mocks.verified).toHaveBeenCalledTimes(1000);
  expect(mocks.current).toHaveBeenCalledTimes(500);
  expect(peak).toBe(1);
});

it("skips room discovery without friends and skips roster and grant reads without pair games", async () => {
  mocks.roomGames.mockResolvedValue([]);
  expect(await readFriendRooms("ava", [])).toEqual([]);
  expect(mocks.roomGames).not.toHaveBeenCalled();
  expect(await readFriendRooms("ava", ["leo"])).toEqual([]);
  expect(mocks.roomGames).toHaveBeenCalledOnce();
  expect(mocks.groups).not.toHaveBeenCalled();
  expect(mocks.containers).not.toHaveBeenCalled();
  expect(mocks.shares).not.toHaveBeenCalled();
});

it("loads outgoing grants only for the sharing preview", async () => {
  mocks.roomGames.mockResolvedValue([{ id: "pair", chatContainerMemberId: "room", players: [{ memberId: "ava" }, { memberId: "leo" }] }]);
  mocks.groups.mockResolvedValue([{ id: "group", runtimeMemberId: "room", members: [] }]);
  mocks.containers.mockResolvedValue([{ memberId: "room", participants: [{ participantMemberId: "ava" }, { participantMemberId: "leo" }] }]);
  mocks.shares.mockResolvedValue([]);
  const initial = await readFriendRooms("ava", ["leo"], "steps");
  expect(initial).toHaveLength(1);
  expect(mocks.groups.mock.calls[0][0].where.runtimeMember.vaultSharesReceived.some).toEqual({
    grantorMemberId: { in: ["leo"] }, status: "granted", projectionScopeKey: expect.stringContaining("steps"),
  });
  expect(mocks.shares).not.toHaveBeenCalled();
  expect(await readFriendRooms("ava", ["leo"])).toEqual([{ ...initial[0], sharingRevision: expect.stringMatching(/^[0-9a-f]{64}$/u) }]);
  expect(mocks.shares).toHaveBeenCalledOnce();
});

it.each([true, false])("uses only the latest bound game per friend, including when eligible is %s", async eligible => {
  const pair = [{ memberId: "ava" }, { memberId: "leo" }];
  const ids = ["recent", "earlier"];
  mocks.roomGames.mockResolvedValue(ids.map(id => ({ id, chatContainerMemberId: id, players: pair })));
  mocks.groups.mockResolvedValue(ids.map(id => ({ id, runtimeMemberId: id, members: [] })));
  mocks.containers.mockResolvedValue(ids.map(id => ({ memberId: id,
    participants: (!eligible && id === "recent" ? [...pair, { memberId: "nora" }] : pair)
      .map(person => ({ participantMemberId: person.memberId })) })));
  mocks.shares.mockResolvedValue([]);
  const rooms = await readFriendRooms("ava", ["leo"]);
  expect(rooms.map(room => room.gameId)).toEqual(eligible ? ["recent"] : []);
});
