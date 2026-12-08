import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FriendGameSeries } from "@/src/lib/game/progress/friend-games";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  profiles: vi.fn(), profile: vi.fn(), blocks: vi.fn(), games: vi.fn(), open: vi.fn(),
  current: vi.fn(), friends: vi.fn(), after: vi.fn(), settle: vi.fn(), inference: vi.fn(),
  health: vi.fn(), rooms: vi.fn(),
}));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: mocks.after }));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({
  gameProfile: { findMany: mocks.profiles, findUnique: mocks.profile }, gameBlock: { findMany: mocks.blocks },
}) }));
vi.mock("@/src/lib/game/http/auth", () => ({
  requireGameMemberAuth: async () => ({ member: { id: "viewer" } }), assertGameMemberAuthCurrentForRead: mocks.current, assertGameMemberAuthCurrentTx: mocks.current,
}));
vi.mock("@/src/lib/game/crypto", () => ({ openGameTexts: mocks.open }));
vi.mock("@/src/lib/game/progress/friend-games", async original => ({
  ...await original<typeof import("@/src/lib/game/progress/friend-games")>(), readFriendGameSeries: mocks.games,
}));
vi.mock("@/src/lib/game/progress/friends-reader", () => ({ readProgressFriends: mocks.friends }));
vi.mock("@/src/lib/game/progress/awards", () => ({ settleAwards: mocks.settle }));
vi.mock("@/src/lib/game/progress/series", async original => ({
  ...await original<typeof import("@/src/lib/game/progress/series")>(), scheduleInference: mocks.inference,
}));
vi.mock("@/src/lib/game/progress/friend-health", () => ({ readFriendHealthSeries: mocks.health }));
vi.mock("@/src/lib/game/progress/friend-sharing", () => ({ readFriendRooms: mocks.rooms }));

import { GET } from "../app/api/game/v1/progress/friends/route";
import { friendsSchema } from "@/src/lib/game/progress/contract";
import { friendMeasure } from "@/src/lib/game/progress/friend-games";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { gameMediaUrl } from "@/src/lib/game/views";

type Profile = {
  memberId: string; firstNameEncrypted: string; photoKey: string | null; timeZone: string; createdAt: Date;
  everyoneJoinedAt: Date | null; everyonePhotoHidden: boolean; member: { suspendedAt: Date | null };
};
type ProfileWhere = {
  memberId?: string | { in?: string[]; gt?: string }; everyoneJoinedAt?: { not: null }; member?: { suspendedAt: null };
  blocksMade?: { none: { blockedMemberId: string } };
  blocksReceived?: { none: { blockerMemberId: string } };
  OR?: ProfileWhere[];
};
type ProfileQuery = { where: ProfileWhere; select: Record<string, unknown>; take?: number };
const idFilter = (where: ProfileWhere) => typeof where.memberId === "object" ? where.memberId : {};
const matches = (row: Profile, where: ProfileWhere): boolean =>
  (typeof where.memberId !== "string" || row.memberId === where.memberId) &&
  (typeof where.memberId !== "object" || (!where.memberId.in || where.memberId.in.includes(row.memberId)) &&
    (!where.memberId.gt || row.memberId > where.memberId.gt)) &&
  (!where.blocksMade || !blocks.some(b => b.blockerMemberId === row.memberId && b.blockedMemberId === where.blocksMade?.none.blockedMemberId)) &&
  (!where.blocksReceived || !blocks.some(b => b.blockedMemberId === row.memberId && b.blockerMemberId === where.blocksReceived?.none.blockerMemberId)) &&
  (!where.everyoneJoinedAt || row.everyoneJoinedAt !== null) &&
  (!where.member || row.member.suspendedAt === null) &&
  (!where.OR || where.OR.some(part => matches(row, part)));
let profiles: Profile[];
let blocks: { blockerMemberId: string; blockedMemberId: string }[];
let series: FriendGameSeries;
const date = "2026-11-04";
const peer = (index: number) => `peer-${String(index).padStart(2, "0")}`;
const request = (query = "measure=pushups.reps&scope=everyone", signal?: AbortSignal) =>
  new Request(`https://example.test/api/game/v1/progress/friends?${query}`, { signal });
const profile = (memberId: string): Profile => ({ memberId, firstNameEncrypted: `sealed-${memberId}`,
  photoKey: null, timeZone: "UTC", createdAt: new Date("2026-10-02T12:00:00Z"),
  everyoneJoinedAt: new Date("2026-11-12T12:00:00Z"), everyonePhotoHidden: false, member: { suspendedAt: null } });
const names = (rows: { memberId: string }[]) => rows.map(row => row.memberId === "viewer" ? "Rill" : `Player ${row.memberId.slice(-2)}`);
const own = () => profiles.find(row => row.memberId === "viewer")!;
const subject = () => profiles.find(row => row.memberId === peer(5))!;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-19T12:00:00Z"));
  profiles = [profile("viewer"), ...Array.from({ length: 10 }, (_, index) => profile(peer(index + 1)))];
  blocks = [];
  series = { windowed: true, amounts: new Map(profiles.map((row, index) => [row.memberId,
    [{ measureId: "pushups.reps", date, amount: index === 0 ? 55 : (11 - index) * 10 }]])),
    measures: new Map([["pushups.reps", friendMeasure("pushups.reps")]]), pending: [],
    tasks: new Map([["viewer", new Map([["pushups.reps", { date, text: "Synthetic private task" }]])]]) };
  mocks.profile.mockImplementation(({ where }: { where: { memberId: string } }) =>
    profiles.find(row => row.memberId === where.memberId) ?? null);
  mocks.profiles.mockImplementation(({ where, take }: ProfileQuery) => profiles.filter(row => matches(row, where))
    .sort((a, b) => a.memberId.localeCompare(b.memberId)).slice(0, take));
  mocks.blocks.mockImplementation(() => blocks);
  mocks.games.mockImplementation(async () => series);
  mocks.open.mockImplementation(async (rows: { memberId: string }[]) => names(rows));
});

afterEach(() => {
  for (const effect of [mocks.friends, mocks.after, mocks.settle, mocks.inference, mocks.health, mocks.rooms]) {
    expect(effect).not.toHaveBeenCalled();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["range=all", "range=all&back=1", "with=peer-05", "range=month&with=peer-05", "range=year&back=1&with=peer-05", "back=521"])(
  "rejects an unrestricted Everyone query (%s) before private reads", async extra => {
    expect((await GET(request(`measure=pushups.reps&scope=everyone&${extra}`))).status).toBe(400);
    expect(mocks.profile).not.toHaveBeenCalled();
    expect(mocks.profiles).not.toHaveBeenCalled();
    expect(mocks.games).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });

it.each(["steps", "sleep", "steps.steps", "sleep.seconds", "custom.reps", "pushups.days", "pushups", "pushups.reps.extra"])(
  "rejects ineligible %s before private reads", async measure => {
    expect((await GET(request(`measure=${measure}&scope=everyone`))).status).toBe(404);
    expect(mocks.profile).not.toHaveBeenCalled();
    expect(mocks.profiles).not.toHaveBeenCalled();
    expect(mocks.games).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });

it.each(["missing", "suspended"])("refuses a viewer whose profile is %s before loading anyone's games or names", async loss => {
  if (loss === "missing") profiles = profiles.filter(row => row.memberId !== "viewer");
  else own().member.suspendedAt = new Date();
  const response = await GET(request());
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "EVERYONE_NOT_JOINED" } });
  expect(mocks.games).not.toHaveBeenCalled();
  expect(mocks.open).not.toHaveBeenCalled();
});

it("lets a viewer who hasn't joined look at their own place among joined members", async () => {
  own().everyoneJoinedAt = null;
  profiles.push({ ...profile("peer-99"), everyoneJoinedAt: null });
  series.amounts.set("peer-99", [{ measureId: "pushups.reps", date, amount: 58 }]);
  const response = await GET(request());
  expect(response.status).toBe(200);
  const body = friendsSchema.parse(await response.json());
  expect(body.everyoneJoined).toBe(false);
  expect(body.rows.map(row => [row.memberId, row.rank, row.me])).toEqual([[peer(1), 1, false], [peer(2), 2, false],
    [peer(3), 3, false], [peer(4), 4, false], [peer(5), 5, false], ["viewer", 6, true], [peer(6), 7, false],
    [peer(7), 8, false], [peer(8), 9, false]]);
  expect(body.top).toBe(55);
  // Another member who only looks is on no one's board, their own aside.
  expect(mocks.games.mock.calls[0][0]).not.toContain("peer-99");
  expect(mocks.open.mock.calls[0][0].map((row: { memberId: string }) => row.memberId)).toContain("viewer");
});

it("never puts a member who hasn't joined on a joined viewer's board", async () => {
  subject().everyoneJoinedAt = null;
  series.amounts.set(peer(5), [{ measureId: "pushups.reps", date, amount: 1000 }]);
  const body = friendsSchema.parse(await (await GET(request())).json());
  expect(body.everyoneJoined).toBe(true);
  expect(body.rows.map(row => row.memberId)).not.toContain(peer(5));
  expect(body.rows.map(row => [row.memberId, row.rank])).toEqual([[peer(1), 1], [peer(2), 2], [peer(3), 3], [peer(4), 4],
    ["viewer", 5], [peer(6), 6], [peer(7), 7], [peer(8), 8]]);
  expect(body.top).toBe(50);
  expect(mocks.games.mock.calls[0][0]).not.toContain(peer(5));
});

it("leaves the photo off every Everyone row of a member who joined with name only", async () => {
  for (const row of profiles) row.photoKey = `game/${row.memberId}/photo.jpg`;
  for (const id of [peer(1), peer(5), "viewer"]) profiles.find(row => row.memberId === id)!.everyonePhotoHidden = true;
  const body = friendsSchema.parse(await (await GET(request())).json());
  const avatars = Object.fromEntries(body.rows.map(row => [row.memberId, row.avatarUrl]));
  expect(avatars[peer(1)]).toBeNull();
  expect(avatars[peer(5)]).toBeNull();
  expect(avatars.viewer).toBeNull();
  expect(avatars[peer(4)]).toBe(gameMediaUrl(`game/${peer(4)}/photo.jpg`));
});

it("leaves top off until ten people are ranked", async () => {
  profiles = profiles.slice(0, 9);
  const body = friendsSchema.parse(await (await GET(request())).json());
  expect(body.rows.find(row => row.me)).toMatchObject({ rank: 6 });
  expect(body.top).toBeNull();
  profiles.push(profile(peer(9)));
  expect(friendsSchema.parse(await (await GET(request())).json()).top).toBe(60);
});

it("returns only places 1 to 3, the three positions on each side and their public fields", async () => {
  const response = await GET(request());
  expect(response.status).toBe(200);
  const raw = await response.json();
  const body = friendsSchema.parse(raw);
  const visible = [peer(1), peer(2), peer(3), peer(4), peer(5), "viewer", peer(6), peer(7), peer(8)];
  expect(body.rows.map(row => row.memberId)).toEqual(visible);
  expect(body.chart.map(line => line.memberId)).toEqual([peer(1), peer(2), peer(3), "viewer"]);
  expect(body.chart.map(line => line.points)).toEqual([100, 90, 80, 55].map(total => [[date, total]]));
  expect(body).toMatchObject({ scope: "everyone", everyoneJoined: true, range: "month", incomplete: false,
    from: "2026-11-01", to: "2026-11-30", back: 0, earlier: true, top: 55,
    shareAsk: false, shareAudience: [], departureNotice: null, challenge: null });
  // Ranks place each row in the whole board of eleven.
  expect(body.rows.map(row => row.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const row of raw.rows) {
    expect(Object.keys(row).sort()).toEqual(["avatarUrl", "firstName", "invited", "joinedOn", "me", "memberId", "private", "rank", "total"]);
    expect(row).toMatchObject({ joinedOn: null, private: false, invited: false });
  }
  expect(JSON.stringify(raw)).not.toMatch(/Synthetic private task|sealed-|everyoneJoinedAt|timeZone/);
  expect(mocks.open).toHaveBeenCalledOnce();
  expect(mocks.open.mock.calls[0][0].map((row: { memberId: string }) => row.memberId).sort()).toEqual([...visible].sort());
  const identityReads = mocks.profiles.mock.calls.map(([query]) => query as ProfileQuery)
    .filter(query => query.select.firstNameEncrypted);
  expect(identityReads).toHaveLength(1);
  expect(identityReads[0].take).toBe(visible.length);
  expect(idFilter(identityReads[0].where).in?.sort()).toEqual([...visible].sort());
  expect(mocks.current).toHaveBeenCalledOnce();
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(body.pills).toContainEqual(expect.objectContaining({ id: "pushups.reps", everyone: true }));
  expect(body.pills.filter(pill => ["steps", "sleep"].includes(pill.id)).map(pill => pill.everyone)).toEqual([false, false]);
});

it("bounds tied groups by position instead of returning the entire tied rank", async () => {
  profiles = [profile("viewer"), ...Array.from({ length: 23 }, (_, index) => profile(peer(index + 1)))];
  series.amounts = new Map(profiles.map(row => [row.memberId, [{ measureId: "pushups.reps", date,
    amount: row.memberId === "viewer" ? 55 : row.memberId <= peer(20) ? 60 : 50 }]]));
  const body = friendsSchema.parse(await (await GET(request())).json());
  // Twenty share first place: ten of them by position, then the three just ahead of you.
  const podium = Array.from({ length: 10 }, (_, index) => peer(index + 1));
  expect(body.rows.map(row => row.memberId)).toEqual([...podium, peer(18), peer(19), peer(20), "viewer", peer(21), peer(22), peer(23)]);
  expect(body.rows.map(row => row.rank)).toEqual([...Array(13).fill(1), 21, 22, 22, 22]);
  expect(body.top).toBe(88);
  expect(body.chart.map(line => line.memberId)).toEqual([...podium, "viewer"]);
  expect(mocks.open.mock.calls[0][0]).toHaveLength(17);
});

/** A board of `size` with you at `rank`; everyone else's total is distinct. */
function board(size: number, rank: number) {
  profiles = [profile("viewer"), ...Array.from({ length: size - 1 }, (_, index) => profile(peer(index + 1)))];
  series.amounts = new Map(profiles.map((row, index) => [row.memberId, [{ measureId: "pushups.reps", date,
    amount: index === 0 ? 1000 - (rank - 0.5) * 10 : 1000 - index * 10 }]]));
}

it("sends places 1 to 3 before your neighbours and draws their lines with yours", async () => {
  board(60, 44);
  const body = friendsSchema.parse(await (await GET(request())).json());
  expect(body.rows.map(row => row.rank)).toEqual([1, 2, 3, 41, 42, 43, 44, 45, 46, 47]);
  expect(body.rows.map(row => row.memberId)).toEqual([peer(1), peer(2), peer(3), peer(41), peer(42), peer(43), "viewer",
    peer(44), peer(45), peer(46)]);
  expect(body.chart.map(line => line.memberId)).toEqual([peer(1), peer(2), peer(3), "viewer"]);
  expect(body.top).toBe(74);
  expect(mocks.open.mock.calls[0][0]).toHaveLength(10);
});

it("sends each person once when you're on the podium, with a line for the next one down", async () => {
  board(60, 2);
  const body = friendsSchema.parse(await (await GET(request())).json());
  expect(body.rows.map(row => row.rank)).toEqual([1, 2, 3, 4, 5]);
  expect(body.rows.map(row => row.memberId)).toEqual([peer(1), "viewer", peer(2), peer(3), peer(4)]);
  expect(body.chart.map(line => line.memberId)).toEqual([peer(1), "viewer", peer(2), peer(3)]);
  board(60, 1);
  const first = friendsSchema.parse(await (await GET(request())).json());
  expect(first.rows.map(row => row.rank)).toEqual([1, 2, 3, 4]);
  expect(first.chart.map(line => line.memberId)).toEqual(["viewer", peer(1), peer(2), peer(3)]);
});

it("sends both people tied for third", async () => {
  board(60, 44);
  series.amounts.get(peer(4))![0].amount = 970;
  const body = friendsSchema.parse(await (await GET(request())).json());
  expect(body.rows.map(row => [row.memberId, row.rank])).toEqual([[peer(1), 1], [peer(2), 2], [peer(3), 3], [peer(4), 3],
    [peer(41), 41], [peer(42), 42], [peer(43), 43], ["viewer", 44], [peer(44), 45], [peer(45), 46], [peer(46), 47]]);
  expect(body.chart.map(line => line.memberId)).toEqual([peer(1), peer(2), peer(3), peer(4), "viewer"]);
});

it.each(["left", "suspended", "blocked"])("drops a podium member who becomes %s while names open", async change => {
  board(60, 44);
  const leader = profiles.find(row => row.memberId === peer(1))!;
  mocks.open.mockImplementationOnce(async (rows: { memberId: string }[]) => {
    if (change === "left") leader.everyoneJoinedAt = null;
    if (change === "suspended") leader.member.suspendedAt = new Date();
    if (change === "blocked") blocks = [{ blockerMemberId: peer(1), blockedMemberId: "viewer" }];
    return names(rows);
  });
  const body = friendsSchema.parse(await (await GET(request())).json());
  // Nobody shown leaves a gap: the leader no longer counts ahead of anyone.
  expect(body.rows.map(row => row.rank)).toEqual([1, 2, 40, 41, 42, 43, 44, 45, 46]);
  expect(body.top).toBe(73);
  expect(body.chart.map(line => line.memberId)).toEqual([peer(2), peer(3), "viewer"]);
});

it("reranks a small board when the leader leaves during the read", async () => {
  board(10, 2);
  mocks.open.mockImplementationOnce(async (rows: { memberId: string }[]) => {
    profiles.find(row => row.memberId === peer(1))!.everyoneJoinedAt = null;
    return names(rows);
  });
  const body = friendsSchema.parse(await (await GET(request())).json());
  expect(body.rows.find(row => row.me)).toMatchObject({ rank: 1 });
  expect(body.top).toBeNull();
});

it("hides a photo the member hides while names open", async () => {
  for (const row of profiles) row.photoKey = `game/${row.memberId}/photo.jpg`;
  mocks.open.mockImplementationOnce(async (rows: { memberId: string }[]) => { subject().everyonePhotoHidden = true; return names(rows); });
  const body = friendsSchema.parse(await (await GET(request())).json());
  expect(body.rows.find(row => row.memberId === peer(5))).toMatchObject({ avatarUrl: null });
  expect(body.rows.find(row => row.memberId === peer(4))?.avatarUrl).toBe(gameMediaUrl(`game/${peer(4)}/photo.jpg`));
});

it("draws no line for someone a tied podium keeps off the rows", async () => {
  profiles = ["viewer", peer(1), peer(2), peer(3), peer(4)].map(profile);
  series.amounts = new Map([["viewer", 50], [peer(1), 40], [peer(2), 30], [peer(3), 30], [peer(4), 20]]
    .map(([id, amount]) => [id as string, [{ measureId: "pushups.reps", date, amount: amount as number }]]));
  const body = friendsSchema.parse(await (await GET(request())).json());
  expect(body.rows.map(row => [row.memberId, row.rank])).toEqual([["viewer", 1], [peer(1), 2], [peer(2), 3], [peer(3), 3]]);
  expect(body.chart.map(line => line.memberId)).toEqual(["viewer", peer(1), peer(2), peer(3)]);
});

it("reports the membership the last read saw", async () => {
  let reads = 0;
  mocks.profile.mockImplementation(({ where }: { where: { memberId: string } }) => {
    const row = profiles.find(candidate => candidate.memberId === where.memberId) ?? null;
    if (++reads === 2) { const seen = row && { ...row }; own().everyoneJoinedAt = null; return seen; }
    return row;
  });
  const body = friendsSchema.parse(await (await GET(request())).json());
  expect(body.everyoneJoined).toBe(false);
  expect(body.rows.find(row => row.me)).toMatchObject({ rank: 6 });
});

it("keeps a joined viewer with no exercise history while omitting zero-total peers", async () => {
  series.amounts.delete("viewer");
  series.amounts.set(peer(10), [{ measureId: "pushups.reps", date, amount: 0 }]);
  const response = await GET(request());
  expect(response.status).toBe(200);
  const body = friendsSchema.parse(await response.json());
  expect(body.rows.map(row => row.memberId)).toEqual([peer(1), peer(2), peer(3), peer(7), peer(8), peer(9), "viewer"]);
  expect(body.rows.at(-1)).toMatchObject({ me: true, rank: 10, total: { value: 0 } });
  expect(body.top).toBe(100);
  expect(body.chart.at(-1)).toEqual({ memberId: "viewer", points: [] });
});

it.each(["games", "names"])("shows a viewer who leaves during private %s reads as one who only looks", async stage => {
  if (stage === "games") mocks.games.mockImplementationOnce(async () => { own().everyoneJoinedAt = null; return series; });
  else mocks.open.mockImplementationOnce(async (rows: { memberId: string }[]) => { own().everyoneJoinedAt = null; return names(rows); });
  const response = await GET(request());
  expect(response.status).toBe(200);
  const body = friendsSchema.parse(await response.json());
  expect(body.everyoneJoined).toBe(false);
  expect(body.rows.find(row => row.me)).toMatchObject({ memberId: "viewer", rank: 6 });
});

it.each(["games", "names"])("returns 403 if the viewer is suspended during private %s reads", async stage => {
  if (stage === "games") mocks.games.mockImplementationOnce(async () => { own().member.suspendedAt = new Date(); return series; });
  else mocks.open.mockImplementationOnce(async (rows: { memberId: string }[]) => { own().member.suspendedAt = new Date(); return names(rows); });
  const response = await GET(request());
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "EVERYONE_NOT_JOINED" } });
});

it.each(["left", "suspended", "blocked", "blockedBy"])("drops a subject who becomes %s while names open", async change => {
  mocks.open.mockImplementationOnce(async (rows: { memberId: string }[]) => {
    if (change === "left") subject().everyoneJoinedAt = null;
    if (change === "suspended") subject().member.suspendedAt = new Date();
    if (change === "blocked") blocks = [{ blockerMemberId: "viewer", blockedMemberId: peer(5) }];
    if (change === "blockedBy") blocks = [{ blockerMemberId: peer(5), blockedMemberId: "viewer" }];
    return names(rows);
  });
  const response = await GET(request());
  expect(response.status).toBe(200);
  const body = friendsSchema.parse(await response.json());
  expect(body.rows.map(row => row.memberId)).not.toContain(peer(5));
  expect(body.chart.map(line => line.memberId)).not.toContain(peer(5));
  expect(body.rows.some(row => row.me)).toBe(true);
  expect(body.rows.length).toBeLessThanOrEqual(9);
  expect(body.chart.length).toBeLessThanOrEqual(4);
});

it("rechecks the authenticated session before returning the board", async () => {
  mocks.current.mockRejectedValueOnce(hostedOnboardingError({ code: "SESSION_EXPIRED", httpStatus: 401, message: "Sign in again." }));
  expect((await GET(request())).status).toBe(401);
});

it("threads the request signal and month through private game and name reads", async () => {
  const input = request();
  expect((await GET(input)).status).toBe(200);
  expect(mocks.games).toHaveBeenCalledWith(expect.any(Array), expect.anything(),
    { viewer: "viewer", period: { from: "2026-11-01", to: "2026-11-19" } }, input.signal);
  expect(mocks.open).toHaveBeenCalledWith(expect.any(Array), input.signal);
});

it.each([
  ["range=week&back=1", { from: "2026-11-09", to: "2026-11-15" }, { from: "2026-11-09", to: "2026-11-15" }],
  ["range=sixMonths", { from: "2026-06-01", to: "2026-11-30" }, { from: "2026-06-01", to: "2026-11-19" }],
  ["range=year&back=1", { from: "2025-01-01", to: "2025-12-31" }, { from: "2025-01-01", to: "2025-12-31" }],
])("reads and answers the asked period (%s)", async (query, period, read) => {
  series.amounts.get("viewer")!.push({ measureId: "pushups.reps", date: "2024-12-31", amount: 1 });
  const body = friendsSchema.parse(await (await GET(request(`measure=pushups.reps&scope=everyone&${query}`))).json());
  expect(mocks.games).toHaveBeenCalledWith(expect.any(Array), expect.anything(), { viewer: "viewer", period: read }, expect.anything());
  expect(body).toMatchObject({ ...period, earlier: true });
  expect(body.back).toBe(query.includes("back=1") ? 1 : 0);
});

it("closes the arrow before the viewer's first Murph day", async () => {
  const body = friendsSchema.parse(await (await GET(request("measure=pushups.reps&scope=everyone&range=month&back=1"))).json());
  expect(body).toMatchObject({ from: "2026-10-01", to: "2026-10-31", back: 1, earlier: false });
});

it("never returns a partial board after cancellation during private reads", async () => {
  const controller = new AbortController();
  mocks.open.mockImplementationOnce(async (rows: { memberId: string }[]) => { controller.abort(); return names(rows); });
  expect((await GET(request(undefined, controller.signal))).status).not.toBe(200);
});

it("records the Everyone scope without identities in progress timing", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  expect((await GET(request())).status).toBe(200);
  const events = info.mock.calls.map(([line]) => JSON.parse(String(line)));
  expect(events).toContainEqual(expect.objectContaining({ event: "game.progress.read.timing", scope: "everyone", pill: "pushups.reps" }));
  expect(JSON.stringify(events)).not.toMatch(/viewer|peer-|sealed-|Rill/);
});


it("pages a large cohort while opening only the selected identities", async () => {
  profiles = [profile("viewer"), ...Array.from({ length: 503 }, (_, index) => profile(`member-${String(index).padStart(4, "0")}`))];
  series.amounts = new Map(profiles.map((row, index) => [row.memberId,
    [{ measureId: "pushups.reps", date, amount: index === 0 ? 250 : index }]]));
  const response = await GET(request());
  expect(response.status).toBe(200);
  const body = friendsSchema.parse(await response.json());
  expect(body.rows).toHaveLength(10);
  expect(body.chart).toHaveLength(4);
  const cohortReads = mocks.profiles.mock.calls.map(([query]) => query as ProfileQuery)
    .filter(query => !query.select.firstNameEncrypted);
  expect(cohortReads).toHaveLength(3); // Two initial pages and one selected-subject recheck.
  expect(cohortReads.every(query => query.take === 500)).toBe(true);
  expect(idFilter(cohortReads[1].where).gt).toBeDefined();
  expect(mocks.open.mock.calls[0][0]).toHaveLength(10);
});

it("keeps the pill catalog independent of other members' exercises", async () => {
  series.windowed = undefined;
  series.amounts.get("viewer")!.push({ measureId: "squats.reps", date, amount: 12 });
  series.measures.set("squats.reps", friendMeasure("squats.reps"));
  const body = friendsSchema.parse(await (await GET(request())).json());
  expect(body.pills.map(pill => pill.id)).toContain("squats.reps");
});
