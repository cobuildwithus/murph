import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostedVaultShareProjectionKindToScope, buildHostedVaultShareProjectionScopeKey, resolveHostedVaultShareDataSource, type HostedVaultShareFixedProjectionKind } from "@murphai/hosted-execution/vault-share";

const mocks = vi.hoisted(() => ({ afterResponse: vi.fn(), audience: vi.fn(), route: vi.fn(), wake: vi.fn(), afterDecrypt: vi.fn(), decrypt: vi.fn() }));
vi.mock("@/src/lib/game/chat-membership", async original => ({
  ...await original<typeof import("@/src/lib/game/chat-membership")>(), readGameChatAudience: mocks.audience,
}));
vi.mock("@/src/lib/hosted-routing/thread-route-store", async original => ({
  ...await original<typeof import("@/src/lib/hosted-routing/thread-route-store")>(), readHostedThreadRouteByThreadIdentity: mocks.route,
}));
vi.mock("@/src/lib/hosted-mailbox/runtime-access", () => ({ hasHostedRuntimeActiveAccess: vi.fn().mockResolvedValue(true) }));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: mocks.afterResponse }));
vi.mock("@/src/lib/hosted-orchestration/signal-runtime", () => ({ signalHostedMailboxAppendRuntime: mocks.wake }));
vi.mock("@/src/lib/hosted-vault-share/projection-snapshot", async original => {
  const actual = await original<typeof import("@/src/lib/hosted-vault-share/projection-snapshot")>();
  return { ...actual, decryptHostedVaultShareProjectionSnapshots: async (input: Parameters<typeof actual.decryptHostedVaultShareProjectionSnapshots>[0]) => {
    mocks.decrypt(input.entries.length, input.requestedHistoryDays);
    const result = await actual.decryptHostedVaultShareProjectionSnapshots(input);
    await mocks.afterDecrypt();
    return result;
  }, decryptHostedVaultShareProjectionSnapshotsWithAgeGroups: async (input: Parameters<typeof actual.decryptHostedVaultShareProjectionSnapshotsWithAgeGroups>[0]) => {
    mocks.decrypt(input.entries.length, input.requestedHistoryDays);
    const result = await actual.decryptHostedVaultShareProjectionSnapshotsWithAgeGroups(input);
    await mocks.afterDecrypt();
    return result;
  } };
});

import { getPrisma } from "@/src/lib/prisma";
import { hostedAuthAdapter } from "@/src/lib/better-auth/adapter";
import { serializeHostedNativeSessionToken } from "@/src/lib/better-auth/transport";
import { prepareExtendedProfile } from "@/src/lib/health-profile/profile";
import { requireGameMemberAuth } from "@/src/lib/game/http/auth";
import { profileFactorLookupKeys } from "@/src/lib/hosted-onboarding/contact-privacy-core";
import { prepareProfilePairBoard, readPairBoard, savePairBoardSharing as saveSharing } from "@/src/lib/game/board";
import { addHostedGroupPairBoardSharingTx, readHostedGroupBoardData, leaveHostedGroupMemberTx } from "@/src/lib/hosted-groups/group-store";
import { hasHostedRuntimeActiveAccess } from "@/src/lib/hosted-mailbox/runtime-access";
import { recordHostedConsentGrant, revokeHostedConsentScope, buildCurrentHostedConsentDocumentVersions } from "@/src/lib/legal/consent";
import { createHostedEmailLookupKey } from "@/src/lib/hosted-onboarding/contact-privacy";
import { createHostedLinqParticipantContact } from "@/src/lib/hosted-onboarding/linq-participant-contact";
import { grantHostedVaultShareTx } from "@/src/lib/hosted-vault-share/share-grant-store";
import { encryptHostedVaultShareProjectionSnapshot } from "@/src/lib/hosted-vault-share/projection-snapshot";
import { readFriendRooms } from "@/src/lib/game/progress/friend-sharing";
import { addDays } from "@/src/lib/game/time";
import { GET } from "../app/api/game/v1/people/[memberId]/board/route";
import { PUT } from "../app/api/game/v1/people/[memberId]/board/sharing/route";

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:127\.0\.0\.1|localhost):\d+\/murph_test_[a-z0-9_]+$/u.test(process.env.DATABASE_URL ?? "")) throw new Error("Pair board proof needs an isolated loopback test database.");
const db = getPrisma();
const members: string[] = [], games: string[] = [], groups: string[] = [];
const today = () => new Date().toISOString().slice(0, 10);
const savePairBoardSharing = (viewerId: string, otherId: string, input: Omit<Parameters<typeof saveSharing>[2], "beforeMutationTx">) =>
  saveSharing(viewerId, otherId, { ...input, beforeMutationTx: async () => {} });
async function fixture(joined = false) {
  const a = randomUUID(), b = randomUUID(), room = randomUUID(), groupId = randomUUID(), gameId = randomUUID();
  members.push(a, b, room); groups.push(groupId); games.push(gameId);
  await db.hostedMember.createMany({ data: [a, b, room].map(id => ({ id, billingStatus: "active" })) });
  await db.hostedThreadContainer.create({ data: { memberId: room, ownerMemberId: b } });
  for (const id of [a, b]) {
    await db.gameProfile.create({ data: { memberId: id, firstNameEncrypted: "synthetic", timeZone: "UTC" } });
    await db.hostedMemberEmailAuthorization.create({ data: { memberId: id, verifiedEmailLookupKey: createHostedEmailLookupKey(`${id}@example.test`), verifiedEmailVerifiedAt: new Date() } });
    for (const scope of ["launch.legal", "launch.health-data"] as const) await recordHostedConsentGrant({ memberId: id, scope,
      acceptedDocumentVersions: buildCurrentHostedConsentDocumentVersions(scope), prisma: db });
  }
  await db.hostedGroup.create({ data: { id: groupId, ownerMemberId: b, runtimeMemberId: room, members: { create: [b, ...(joined ? [a] : [])].map(memberId => ({ id: randomUUID(), memberId, role: memberId === b ? "owner" : "member", joinedAt: new Date() })) } } });
  await db.game.create({ data: { id: gameId, createdBy: a, wordsOwnerMemberId: a, maxPlayers: 2, status: "live", lengthDays: 30,
    terms: { v: 1, versions: [{ n: 1, fromDay: 0, schedule: { count: 10 }, stakes: [] }] }, termsWordsEncrypted: "synthetic",
    chatContainerMemberId: room, startedAt: new Date(),
    players: { create: [a, b].map((memberId, seat) => ({ memberId, seat, timeZone: "UTC", dayOne: new Date(`${addDays(today(), -20)}T00:00:00Z`), joinedAt: new Date() })) } } });
  const token = randomUUID().replaceAll("-", "");
  const adapter = hostedAuthAdapter(db)({});
  const dates = { createdAt: new Date(), updatedAt: new Date() };
  await adapter.create({ model: "user", forceAllowId: true,
    data: { id: a, email: `${a}@example.test`, emailVerified: true, name: "", ...dates } });
  await adapter.create({ model: "session", forceAllowId: true,
    data: { id: `session-${a}`, userId: a, token, expiresAt: new Date(Date.now() + 3_600_000), ...dates } });
  const revoke = () => adapter.delete({ model: "session", where: [{ field: "id", value: `session-${a}` }] });
  const request = (body?: unknown, afterAdmission?: () => Promise<unknown>) => new Request("https://example.test/board/sharing", {
    method: body === undefined ? "GET" : "PUT",
    headers: { authorization: `Bearer ${serializeHostedNativeSessionToken(token)}` },
    ...(body === undefined ? {} : { duplex: "half", body: new ReadableStream({ async pull(controller) {
      await afterAdmission?.();
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      controller.close();
    } }, { highWaterMark: 0 }) }),
  });
  mocks.audience.mockResolvedValue({ memberIds: [a, b], contacts: [a, b].map(id => createHostedLinqParticipantContact({ kind: "email", value: `${id}@example.test` })!), keys: { candidates: [], current: "synthetic" }, threadId: "synthetic-thread" });
  mocks.route.mockResolvedValue({ containerMemberId: room });
  const read = () => readPairBoard(a, b);
  const raw = () => readHostedGroupBoardData({ groupId, runtimeMemberId: room, viewerId: a, otherId: b, now: new Date() });
  const share = async (memberId: string, kind: HostedVaultShareFixedProjectionKind, published = false, legacy = false, sources = 1, days = 90,
    memberAgeGroup?: { biologicalSex: "female" | "male"; ageFrom: 18 | 20 | 30 | 40 | 50 | 60 | 70 | 80 | 90 }) => {
    const projectionScope = hostedVaultShareProjectionKindToScope(kind);
    const grant = await db.$transaction(tx => grantHostedVaultShareTx({ tx, grantorMemberId: memberId, destinationMemberId: room, projectionScope, now: new Date() }));
    if (published) {
      const authority = { id: grant.id, destinationMemberId: room, grantorMemberId: memberId, projectionScope, projectionScopeKey: buildHostedVaultShareProjectionScopeKey(projectionScope), projectionKind: kind };
      const values = { "resting-heart-rate-days.v0": ["resting-heart-rate", "bpm", 65], "sleep-duration-days.v0": ["total-sleep-minutes", "minutes", 430], "steps-days.v0": ["steps", "steps", 8000], "vo2-max-days.v0": ["estimated-vo2-max", "mL/kg/min", 42] } as const;
      if (!(kind in values)) throw new Error("Fixture snapshot kind not supported");
      const metric = values[kind as keyof typeof values];
      const ciphertext = await encryptHostedVaultShareProjectionSnapshot({ share: authority, ...(legacy ? {} : { memberTimeZone: "UTC" }),
        ...(memberAgeGroup ? { memberAgeGroup } : {}), records: Array.from({ length: days }, (_, i) => Array.from({ length: sources }, (_, sourceIndex) => {
        const date = addDays(today(), i - days + 1);
        return { data: { date, metricKey: metric[0], unit: metric[1], value: metric[2] }, source: resolveHostedVaultShareDataSource(`source-${sourceIndex}`)!, recordKey: `${date}.source-${sourceIndex}`, occurredAt: `${date}T00:00:00.000Z` };
      })).flat() });
      await db.hostedVaultShare.update({ where: { id: grant.id }, data: { projectionSnapshotCiphertext: ciphertext } });

    }
    return grant.id;
  };
  return { a, b, room, groupId, gameId, read, raw, share, request, revoke };
}

beforeEach(() => {
  vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 17).toString("base64url"));
  vi.stubEnv("HOSTED_BETTER_AUTH_SECRET", Buffer.alloc(32, 9).toString("base64url"));
  vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", "https://example.test");
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-05T12:00:00Z"));
  vi.clearAllMocks(); mocks.afterDecrypt.mockResolvedValue(undefined); mocks.wake.mockResolvedValue(undefined); process.env.MURPH_GAME_ENABLED = "true"; delete process.env.MURPH_GAME_BOARD_ENABLED;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
afterAll(async () => {
  if (!enabled) return;
  await db.game.deleteMany({ where: { id: { in: games } } });
  await db.hostedGroup.deleteMany({ where: { id: { in: groups } } });
  await db.hostedThreadContainer.deleteMany({ where: { memberId: { in: members } } });
  await db.hostedMember.deleteMany({ where: { id: { in: members } } });
});

describe.skipIf(!enabled)("pair board PostgreSQL authority and routes", () => {
  it("reads bedtime only through the exact sleep-times grant and rechecks it after decrypting", async () => {
    const f = await fixture(true);
    await f.share(f.b, "sleep-duration-days.v0", true);
    const read = async () => (await (await prepareProfilePairBoard(f.a, f.b, true))?.read())?.sleepTimes;
    expect(await read()).toMatchObject({ state: "not_granted", records: [] });
    const id = await f.share(f.b, "sleep-times.v0");
    expect(await read()).toMatchObject({ state: "pending", records: [] });
    const projectionScope = hostedVaultShareProjectionKindToScope("sleep-times.v0");
    const date = today();
    const ciphertext = await encryptHostedVaultShareProjectionSnapshot({ memberTimeZone: "UTC", share: {
      id, destinationMemberId: f.room, grantorMemberId: f.b, projectionScope, projectionKind: "sleep-times.v0",
      projectionScopeKey: buildHostedVaultShareProjectionScopeKey(projectionScope),
    }, records: [{ data: { date, sleepStartAt: addDays(date, -1) + "T22:17:00.000Z", sleepEndAt: date + "T06:39:00.000Z" },
      recordKey: date, occurredAt: date + "T00:00:00.000Z" }] });
    await db.hostedVaultShare.update({ where: { id }, data: { projectionSnapshotCiphertext: ciphertext } });
    expect(await read()).toMatchObject({ state: "available", records: [{ data: { date } }] });
    const before = await prepareProfilePairBoard(f.a, f.b, true);
    await db.hostedVaultShare.update({ where: { id }, data: { status: "revoked" } });
    expect(await db.$transaction(tx => before!.atDisclosure(tx))).toMatchObject({ sleepTimes: { state: "not_granted", records: [] } });
    await db.hostedVaultShare.update({ where: { id }, data: { status: "granted" } });
    mocks.afterDecrypt.mockImplementationOnce(() => db.hostedVaultShare.update({ where: { id }, data: { status: "revoked" } }));
    expect(await read()).toMatchObject({ state: "not_granted", records: [] });
    expect(await f.read()).not.toHaveProperty("sleepTimes");
  });
  it("removes a withdrawn steps grant from every field at final profile disclosure", async () => {
    const f = await fixture(true);
    await db.game.update({ where: { id: f.gameId }, data: { status: "settled", settledAt: new Date() } });
    const auth = await requireGameMemberAuth(f.request());
    await db.healthWorkingOn.create({ data: { memberId: f.b, position: 0, factor: profileFactorLookupKeys(f.b, "steps").current, since: addDays(today(), -18) } });
    const grant = await f.share(f.b, "steps-days.v0", true);
    await f.share(f.a, "steps-days.v0", true);
    const finish = await prepareExtendedProfile(auth, f.b, new AbortController().signal);
    expect((await db.$transaction(finish)).numbers?.steps.state).toBe("available");
    await db.hostedVaultShare.update({ where: { id: grant }, data: { status: "revoked" } });
    const after = await db.$transaction(finish);
    expect(after.numbers?.steps.state).toBe("not_shared");
    expect(after.extras.workingOn[0]).toMatchObject({ state: "notShared" });
    expect(after.extras.workingOn[0]).not.toHaveProperty("series");
    expect(after.extras.compare?.rows.some(r => r.label === "Steps")).toBe(false);
  });
  it.each([false, true])("shows age group only for the other person on an exact granted ranking scope (viewer joined: %s)", async joined => {
    const f = await fixture(joined);
    const group = { biologicalSex: "female", ageFrom: 30 } as const;
    const rhr = await f.share(f.b, "resting-heart-rate-days.v0", true, false, 1, 90, group);
    await f.share(f.a, "resting-heart-rate-days.v0", true, false, 1, 90, group);
    expect((await f.read())?.people.map(person => person.demographics)).toEqual([undefined, group]);
    const response = await GET(f.request(), { params: Promise.resolve({ memberId: f.b }) });
    expect(response.status).toBe(200);
    expect((await response.json()).board.people[1].demographics).toEqual(group);
    expect((await f.raw())?.people[1].demographics).toEqual(group);
    expect((await f.read())?.people[1].numbers.restingHeartRate).toMatchObject({ source: "source-0" });
    const vo2 = await f.share(f.b, "vo2-max-days.v0", true, false, 1, 90, group);
    await db.hostedVaultShare.update({ where: { id: rhr }, data: { status: "revoked", projectionSnapshotCiphertext: null } });
    expect((await f.read())?.people[1].demographics).toEqual(group);
    await db.hostedVaultShare.update({ where: { id: vo2 }, data: { status: "revoked", projectionSnapshotCiphertext: null } });
    expect((await f.read())?.people[1]).not.toHaveProperty("demographics");
  });
  it("omits disagreeing age groups and a group from a revoked exact grant", async () => {
    const f = await fixture(true);
    const rhr = await f.share(f.b, "resting-heart-rate-days.v0", true, false, 1, 90, { biologicalSex: "female", ageFrom: 30 });
    await f.share(f.b, "vo2-max-days.v0", true, false, 1, 90, { biologicalSex: "female", ageFrom: 40 });
    expect((await f.read())?.people[1]).not.toHaveProperty("demographics");
    await db.hostedVaultShare.update({ where: { id: rhr }, data: { status: "revoked", projectionSnapshotCiphertext: null } });
    expect((await f.read())?.people[1].demographics).toEqual({ biologicalSex: "female", ageFrom: 40 });
  });
  async function sharingSnapshot(f: Awaited<ReturnType<typeof fixture>>) {
    return {
      members: await db.hostedGroupMember.findMany({ where: { groupId: f.groupId }, orderBy: { id: "asc" } }),
      shares: await db.hostedVaultShare.findMany({ where: { destinationMemberId: f.room }, orderBy: { id: "asc" } }),
      mailbox: await db.hostedMailboxItem.findMany({ where: { userId: { in: [f.a, f.room] } }, orderBy: { id: "asc" } }),
      counters: await db.hostedMailboxLaneCounter.findMany({ where: { userId: { in: [f.a, f.room] } }, orderBy: [{ userId: "asc" }, { lane: "asc" }] }),
    };
  }
  it("refuses enrollment when a settled game's route has been removed", async () => {
    const f = await fixture();
    await db.game.update({ where: { id: f.gameId }, data: { status: "settled", settledAt: new Date() } });
    const before = await sharingSnapshot(f);
    const actual = await vi.importActual<typeof import("@/src/lib/game/chat-membership")>("@/src/lib/game/chat-membership");
    mocks.audience.mockImplementationOnce(actual.readGameChatAudience);
    const response = await PUT(f.request({ expectedMembershipId: null, numbers: ["steps"] }),
      { params: Promise.resolve({ memberId: f.b }) });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "GAME_NOT_FOUND" } });
    expect(await sharingSnapshot(f)).toEqual(before);
  });
  it("rejects board sharing revoked after admission without writing", async () => {
    const f = await fixture();
    const before = await sharingSnapshot(f);
    const response = await PUT(f.request({ expectedMembershipId: null, numbers: ["steps"] }, f.revoke),
      { params: Promise.resolve({ memberId: f.b }) });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED", retryable: false } });
    expect(await sharingSnapshot(f)).toEqual(before);
  });
  it("waits for member suspension and refuses board sharing without writing", async () => {
    const f = await fixture();
    const before = await sharingSnapshot(f);
    let markHeld!: () => void, release!: () => void, holderPid = 0;
    const held = new Promise<void>(resolve => { markHeld = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    let holding: Promise<void> | undefined;
    const response = PUT(f.request({ expectedMembershipId: null, numbers: ["steps"] }, async () => {
      holding = db.$transaction(async tx => {
        [{ pid: holderPid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx.hostedMember.update({ where: { id: f.a }, data: { suspendedAt: new Date() } });
        markHeld();
        await released;
      });
      await Promise.race([held, holding]);
    }), { params: Promise.resolve({ memberId: f.b }) });
    try {
      await held;
      await vi.waitFor(async () => {
        const [state] = await db.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND ${holderPid} = ANY(pg_blocking_pids(pid))) AS waiting`;
        expect(state.waiting).toBe(true);
      });
    } finally {
      release();
      await holding;
    }
    const result = await response;
    expect(result.status).toBe(403);
    expect(await result.json()).toMatchObject({ error: { code: "HOSTED_MEMBER_SUSPENDED", retryable: false } });
    expect(await sharingSnapshot(f)).toEqual(before);
  });
  it("makes unexpected board write failures retryable and membership refusals final", async () => {
    const f = await fixture();
    const context = { params: Promise.resolve({ memberId: f.b }) };
    const spy = vi.spyOn(db, "$transaction").mockRejectedValueOnce(new Error("Synthetic write failure"));
    try {
      const response = await PUT(f.request({ expectedMembershipId: null, numbers: [] }), context);
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: { code: "INTERNAL_ERROR", retryable: true } });
    } finally { spy.mockRestore(); }
    const refusal = await PUT(f.request({ expectedMembershipId: "stale-membership", numbers: [] }), context);
    expect(refusal.status).toBe(409);
    expect(await refusal.json()).toMatchObject({ error: { code: "MEMBERSHIP_CHANGED", retryable: false } });
  });
  it("distinguishes a readable empty VO2 snapshot from an unpublished grant on the wire", async () => {
    const f = await fixture(true);
    await f.share(f.a, "vo2-max-days.v0", true, false, 0);
    await f.share(f.b, "vo2-max-days.v0");
    const response = await GET(f.request(), { params: Promise.resolve({ memberId: f.b }) });
    expect(response.status).toBe(200);
    const { board } = await response.json();
    expect(board.people[0].numbers.vo2Max).toEqual({ state: "pending", reason: "no_readings" });
    expect(board.people[1].numbers.vo2Max).toEqual({ state: "pending" });
  });
  it("shows shared numbers before joining, admits a pair seat and publishes all four scopes through existing grants", async () => {
    const f = await fixture();
    await f.share(f.b, "steps-days.v0", true);
    expect(await f.read()).toMatchObject({ membershipId: null, myShares: [], people: [
      { member: false, numbers: { steps: { state: "not_shared" } } },
      { member: true, numbers: { steps: { state: "available" }, sleep: { state: "not_shared" } } },
    ] });
    const response = await GET(f.request(), { params: Promise.resolve({ memberId: f.b }) });
    expect(response.status).toBe(200);
    expect((await response.json()).board.people[1].numbers.steps).toMatchObject({ state: "available", latest: { value: 8000 } });
    await db.game.update({ where: { id: f.gameId }, data: { status: "settled" } });
    expect((await f.read())?.people[1].numbers.steps.state).toBe("available");
    const board = await savePairBoardSharing(f.a, f.b, { expectedMembershipId: null, numbers: ["restingHeartRate", "sleep", "steps", "vo2Max"] });
    expect(board?.membershipId).toBeTruthy();
    expect(board?.myShares).toEqual(["restingHeartRate", "sleep", "steps", "vo2Max"]);
    expect(board?.people[0].numbers.steps).toEqual({ state: "pending" });
    expect(board?.people[1].numbers.steps.state).toBe("available");
    expect(mocks.afterResponse).toHaveBeenCalled();
    await mocks.afterResponse.mock.calls.at(-1)![0]();
    expect(mocks.wake).toHaveBeenCalled();
    for (const kind of ["resting-heart-rate-days.v0", "sleep-duration-days.v0", "steps-days.v0", "vo2-max-days.v0"] as const) await f.share(f.a, kind, true);
    const read = await f.read();
    for (const value of Object.values(read!.people[0].numbers)) {
      expect(value.state).toBe("available");
      if (value.state === "available") expect(value.daily).toHaveLength(value.unit === "steps" ? 89 : 90);
    }
  });
  it.each([
    ["07:00:00", "2026-11-03", 88],
    ["08:00:00", "2026-11-04", 89],
  ])("applies the steps cutoff in the composed board at %s local", async (time, through, days) => {
    vi.setSystemTime(new Date(`2026-11-05T${time}-05:00`));
    const f = await fixture(true);
    await db.gamePlayer.updateMany({ where: { gameId: f.gameId }, data: { timeZone: "America/New_York" } });
    await f.share(f.a, "steps-days.v0", true);
    await f.share(f.a, "resting-heart-rate-days.v0", true);
    const board = await f.read();
    expect(board?.window).toEqual({ from: "2026-08-08", through: "2026-11-05" });
    const numbers = board!.people[0].numbers;
    expect(numbers.steps).toMatchObject({ state: "available", latest: { date: through, value: 8000 }, stale: false,
      comparison: { current: { through, value: 8000, days: 7 } } });
    if (numbers.steps.state !== "available") throw new Error("Expected settled steps");
    expect(numbers.steps.daily).toHaveLength(days);
    expect(numbers.steps.daily.every(point => point.date <= through)).toBe(true);
    expect(numbers.restingHeartRate).toMatchObject({ latest: { date: "2026-11-05", value: 65 } });
  });
  it("withdraws deselected Progress grants in earlier pair rooms and preserves unrelated grants", async () => {
    const f = await fixture(true);
    const room = randomUUID(), groupId = randomUUID(), gameId = randomUUID();
    members.push(room); groups.push(groupId); games.push(gameId);
    await db.hostedMember.create({ data: { id: room, billingStatus: "active" } });
    await db.hostedGroup.create({ data: { id: groupId, ownerMemberId: f.b, runtimeMemberId: room,
      members: { create: [f.a, f.b].map(memberId => ({ id: randomUUID(), memberId, role: "member", joinedAt: new Date() })) } } });
    await db.hostedThreadContainer.create({ data: { memberId: room, ownerMemberId: f.b, participants: {
      create: [f.a, f.b].map(id => ({ participantMemberId: id, handleLookupKey: id, firstSeenAt: new Date(), lastSeenAt: new Date() })) } } });
    await db.game.create({ data: { id: gameId, createdBy: f.a, wordsOwnerMemberId: f.a, chatContainerMemberId: room,
      createdAt: new Date("2025-02-01"), status: "settled", lengthDays: 10, terms: {}, termsWordsEncrypted: "synthetic",
      players: { create: [f.a, f.b].map((memberId, seat) => ({ memberId, seat, joinedAt: new Date(), timeZone: "UTC" })) } } });
    for (const [owner, kind] of [[f.a, "sleep-duration-days.v0"], [f.a, "steps-days.v0"],
      [f.a, "vo2-max-days.v0"], [f.b, "sleep-duration-days.v0"]] as const) {
      await db.$transaction(tx => grantHostedVaultShareTx({ tx, grantorMemberId: owner, destinationMemberId: room,
        now: new Date(), projectionScope: hostedVaultShareProjectionKindToScope(kind) }));
    }
    await savePairBoardSharing(f.a, f.b, { expectedMembershipId: (await f.read())!.membershipId, numbers: ["steps"] });
    const grants = await db.hostedVaultShare.findMany({ where: { destinationMemberId: room, status: "granted" },
      select: { grantorMemberId: true, projectionKind: true } });
    expect(grants).toHaveLength(3);
    expect(grants).not.toContainEqual({ grantorMemberId: f.a, projectionKind: "sleep-duration-days.v0" });
  });

  it("requires a fresh board before restoring a revoked permission", async () => {
    const f = await fixture(true);
    await f.share(f.a, "sleep-duration-days.v0");
    await f.share(f.a, "steps-days.v0");
    const context = { params: Promise.resolve({ memberId: f.b }) };
    const original = (await (await GET(f.request(), context)).json()).board;
    const save = (numbers: string[], expectedSharingRevision?: string) => PUT(f.request({
      numbers, expectedMembershipId: original.membershipId, expectedSharingRevision,
    }), context);
    expect((await save(["steps"], original.sharingRevision)).status).toBe(200);
    for (const revision of [original.sharingRevision, undefined]) {
      const response = await save(["sleep"], revision);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "BOARD_SHARING_CHANGED", retryable: false } });
      expect((await f.read())?.myShares).toEqual(["steps"]);
    }
    const current = (await (await GET(f.request(), context)).json()).board;
    expect((await save(["sleep"], current.sharingRevision)).status).toBe(200);
    expect((await f.read())?.myShares).toEqual(["sleep"]);
  });
  it("honors a revocation between the Friends preview and save, then accepts a new preview", async () => {
    const f = await fixture(true);
    await db.hostedThreadContainerParticipant.createMany({ data: [f.a, f.b].map(id => ({
      containerMemberId: f.room, participantMemberId: id, handleLookupKey: id, firstSeenAt: new Date(), lastSeenAt: new Date(),
    })) });
    await f.share(f.a, "steps-days.v0");
    const preview = async () => (await readFriendRooms(f.a, [f.b]))[0];
    const original = await preview();
    const grant = (expectedSharingRevision?: string) => db.$transaction(tx => addHostedGroupPairBoardSharingTx({
      ...original, memberId: f.a, expectedMembershipId: original.membershipId, metrics: ["steps"], expectedSharingRevision,
      now: new Date(), tx,
    }));
    await savePairBoardSharing(f.a, f.b, { expectedMembershipId: original.membershipId, numbers: [] });
    for (const revision of [original.sharingRevision, undefined]) {
      await expect(grant(revision)).rejects.toMatchObject({ code: "BOARD_SHARING_CHANGED" });
    }
    expect((await f.read())?.myShares).toEqual([]);
    await grant((await preview()).sharingRevision);
    expect((await f.read())?.myShares).toEqual(["steps"]);
  });
  it("preserves an unshown scope, deselects, repeats and keeps committed grants when waking fails", async () => {
    const f = await fixture(true);
    const unshown = await f.share(f.a, "sleep-times.v0");
    await f.share(f.a, "steps-days.v0", true);
    const membershipId = (await f.read())!.membershipId;
    mocks.wake.mockRejectedValue(new Error("synthetic unavailable publisher"));
    const save = () => savePairBoardSharing(f.a, f.b, { expectedMembershipId: membershipId, numbers: ["sleep"] });
    await save(); await save();
    expect((await f.read())?.people[0].numbers).toMatchObject({ steps: { state: "not_shared" }, sleep: { state: "pending" } });
    expect(await db.hostedVaultShare.findUnique({ where: { id: unshown } })).toMatchObject({ status: "granted" });
    expect(await db.hostedGroupMember.count({ where: { groupId: f.groupId, memberId: f.a } })).toBe(1);
  });
  it("rejects a stale membership after leave, including leave/rejoin, and requires current consent", async () => {
    const f = await fixture(true);
    const membershipId = (await f.read())!.membershipId!;
    await db.$transaction(tx => leaveHostedGroupMemberTx({ memberId: f.a, membershipId, now: new Date(), tx }));
    await expect(savePairBoardSharing(f.a, f.b, { expectedMembershipId: membershipId, numbers: ["steps"] })).rejects.toMatchObject({ httpStatus: 409, code: "MEMBERSHIP_CHANGED" });
    const joined = await savePairBoardSharing(f.a, f.b, { expectedMembershipId: null, numbers: [] });
    await expect(savePairBoardSharing(f.a, f.b, { expectedMembershipId: membershipId, numbers: [] })).rejects.toMatchObject({ httpStatus: 409 });
    await db.hostedConsentGrant.delete({ where: { memberId_scope: { memberId: f.a, scope: "launch.health-data" } } });
    const context = { params: Promise.resolve({ memberId: f.b }) };
    const response = await PUT(f.request({ expectedMembershipId: joined!.membershipId, numbers: [] }), context);
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("HOSTED_CONSENT_REQUIRED");
    await expect(savePairBoardSharing(f.a, f.b, { expectedMembershipId: joined!.membershipId, numbers: [] })).rejects.toMatchObject({ httpStatus: 403, code: "HOSTED_CONSENT_REQUIRED" });
  });
  it("refuses outsiders, departed seats, unbound games, changed provider audiences and changed routes", async () => {
    const f = await fixture();
    await f.share(f.b, "steps-days.v0", true);
    await expect(readPairBoard(f.room, f.b)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(savePairBoardSharing(f.room, f.b, { expectedMembershipId: null, numbers: [] })).rejects.toMatchObject({ httpStatus: 404 });
    mocks.route.mockResolvedValueOnce({ containerMemberId: "different-room" });
    await expect(savePairBoardSharing(f.a, f.b, { expectedMembershipId: null, numbers: [] })).rejects.toMatchObject({ httpStatus: 404 });
    const evidence = await mocks.audience();
    mocks.audience.mockResolvedValueOnce({ ...evidence, memberIds: [f.a, f.room] });
    await expect(savePairBoardSharing(f.a, f.b, { expectedMembershipId: null, numbers: [] })).rejects.toMatchObject({ httpStatus: 404 });
    mocks.audience.mockImplementationOnce(async () => { await db.game.update({ where: { id: f.gameId }, data: { chatContainerMemberId: null } }); return evidence; });
    await expect(savePairBoardSharing(f.a, f.b, { expectedMembershipId: null, numbers: [] })).rejects.toMatchObject({ httpStatus: 404 });
    expect(await f.read()).toBeNull();
    await db.game.update({ where: { id: f.gameId }, data: { chatContainerMemberId: f.room } });
    await db.gamePlayer.update({ where: { gameId_memberId: { gameId: f.gameId, memberId: f.a } }, data: { leftAt: new Date() } });
    await expect(f.read()).rejects.toMatchObject({ httpStatus: 404 });
  });
  it.each([false, true])("enrolls health sharing in the bound room with a bystander (registered: %s)", async registered => {
    const f = await fixture();
    const evidence = await mocks.audience();
    mocks.audience.mockResolvedValueOnce({ ...evidence,
      contacts: [...evidence.contacts, createHostedLinqParticipantContact({ kind: "email", value: "bystander@example.test" })!],
      memberIds: registered ? [...evidence.memberIds, f.room] : evidence.memberIds });
    await expect(savePairBoardSharing(f.a, f.b, { expectedMembershipId: null, numbers: ["steps"] }))
      .resolves.toMatchObject({ myShares: ["steps"] });
    expect(await db.hostedVaultShare.count({ where: { grantorMemberId: f.a, destinationMemberId: f.room, status: "granted", projectionKind: "steps-days.v0" } })).toBe(1);
  });
  it.each(["join", "leave", "rejoin"])("keeps legacy snapshots pending and rejects a viewer %s during decryption", async change => {
    const f = await fixture(change !== "join");
    await f.share(f.b, "steps-days.v0", true, true);
    expect((await f.read())?.people[1].numbers.steps).toEqual({ state: "pending" });
    await f.share(f.b, "steps-days.v0", true);
    if (change !== "join") await f.share(f.a, "steps-days.v0", true);
    mocks.afterDecrypt.mockImplementationOnce(async () => {
      if (change !== "join") await db.hostedGroupMember.delete({ where: { groupId_memberId: { groupId: f.groupId, memberId: f.a } } });
      if (change !== "leave") await db.hostedGroupMember.create({ data: { id: randomUUID(), groupId: f.groupId, memberId: f.a, role: "member", joinedAt: new Date() } });
    });
    const response = await GET(f.request(), { params: Promise.resolve({ memberId: f.b }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ board: null });
    expect((await f.read())?.people[1].numbers.steps.state).toBe("available");
  });
  it.each(["id", "grantedAt"])("withholds a grant whose %s changes during decryption, and masks a new game block before returning", async field => {
    const f = await fixture();
    const shareId = await f.share(f.b, "steps-days.v0", true);
    mocks.afterDecrypt.mockImplementationOnce(async () => { await db.hostedVaultShare.update({ where: { id: shareId }, data:
      field === "id" ? { id: randomUUID() } : { grantedAt: new Date(Date.now() + 1000) } }); });
    expect((await f.read())?.people[1].numbers.steps).toEqual({ state: "pending" });
    await f.share(f.b, "steps-days.v0", true);
    mocks.afterDecrypt.mockImplementationOnce(async () => { await db.gameBlock.create({ data: { blockerMemberId: f.b, blockedMemberId: f.a } }); });
    await expect(f.read()).rejects.toMatchObject({ httpStatus: 404 });
    await expect(f.read()).rejects.toMatchObject({ httpStatus: 404 });
  });
  it.each(["grant", "consent", "suspension", "membership"])("withholds numbers and demographics after grantor %s changes", async change => {
    const f = await fixture();
    const shareId = await f.share(f.b, "resting-heart-rate-days.v0", true, false, 1, 90, { biologicalSex: "female", ageFrom: 30 });
    expect((await f.read())?.people[1].numbers.restingHeartRate.state).toBe("available");
    mocks.afterDecrypt.mockImplementationOnce(async () => {
      if (change === "grant") await db.hostedVaultShare.update({ where: { id: shareId }, data: { status: "revoked" } });
      if (change === "consent") await revokeHostedConsentScope({ memberId: f.b, scope: "launch.health-data", prisma: db });
      if (change === "suspension") await db.hostedMember.update({ where: { id: f.b }, data: { suspendedAt: new Date() } });
      if (change === "membership") await db.hostedGroupMember.update({ where: { groupId_memberId: { groupId: f.groupId, memberId: f.b } }, data: { id: randomUUID() } });
    });
    const person = (await f.read())?.people[1];
    expect(person?.numbers.restingHeartRate).toEqual({ state: change === "membership" ? "pending" : "not_shared" });
    expect(person).not.toHaveProperty("demographics");
    if (change !== "membership") expect((await f.read())?.people[1].numbers.restingHeartRate).toEqual({ state: "not_shared" });
  });
  it("withholds a non-member's read when runtime access or a pair seat is lost during decryption", async () => {
    const f = await fixture();
    await f.share(f.b, "steps-days.v0", true);
    mocks.afterDecrypt.mockImplementationOnce(() => { vi.mocked(hasHostedRuntimeActiveAccess).mockResolvedValueOnce(false); });
    expect((await f.read())?.people[1].numbers.steps).toEqual({ state: "pending" });
    mocks.afterDecrypt.mockImplementationOnce(async () => {
      await db.gamePlayer.update({ where: { gameId_memberId: { gameId: f.gameId, memberId: f.b } }, data: { leftAt: new Date() } });
    });
    await expect(f.read()).rejects.toMatchObject({ httpStatus: 404 });
  });
  it("reads canonical Day 1 older than the health window and independently of the streak cap", async () => {
    const f = await fixture(true);
    const old = addDays(today(), -200);
    await db.gamePlayer.updateMany({ where: { gameId: f.gameId }, data: { dayOne: new Date(`${old}T00:00:00Z`) } });
    await f.share(f.a, "steps-days.v0", true);
    expect(await f.read()).toMatchObject({ firstGameOn: old, people: [{ numbers: { steps: { comparison: { sinceFirstGame: false } } } }, {}] });
    const extraGames = Array.from({ length: 100 }, () => randomUUID());
    games.push(...extraGames);
    await db.game.createMany({ data: extraGames.map(id => ({ id, createdBy: f.a, wordsOwnerMemberId: f.a, maxPlayers: 2, status: "settled", lengthDays: 7,
      terms: { v: 1, versions: [{ n: 1, fromDay: 0, schedule: { count: 3 }, stakes: [] }] }, termsWordsEncrypted: "synthetic", chatContainerMemberId: f.room })) });
    await db.gamePlayer.createMany({ data: extraGames.flatMap(gameId => [f.a, f.b].map((memberId, seat) => ({ gameId, memberId, seat,
      timeZone: "UTC", joinedAt: new Date(), dayOne: new Date(`${addDays(today(), -7)}T00:00:00Z`) }))) });
    expect(await f.read()).toMatchObject({ firstGameOn: old, people: [{ inARow: null }, { inARow: null }] });
  });
  it("bounds a full eight-source, four-metric read to two batches and only the pair's snapshots", async () => {
    const f = await fixture(true);
    for (const memberId of [f.a, f.b]) for (const kind of ["resting-heart-rate-days.v0", "sleep-duration-days.v0", "steps-days.v0", "vo2-max-days.v0"] as const) {
      await f.share(memberId, kind, true, false, 8);
    }
    const unrelated = randomUUID(); members.push(unrelated);
    await db.hostedMember.create({ data: { id: unrelated, billingStatus: "active" } });
    await db.hostedGroupMember.create({ data: { id: randomUUID(), groupId: f.groupId, memberId: unrelated, role: "member" } });
    mocks.decrypt.mockClear();
    const board = await f.read();
    expect(board?.people).toHaveLength(2);
    expect(mocks.decrypt.mock.calls).toEqual([[4, 180], [4, 180]]);
    for (const person of board!.people) for (const metric of Object.values(person.numbers)) {
      expect(metric.state).toBe("available");
      if (metric.state === "available") expect(metric.daily).toHaveLength(metric.unit === "steps" ? 89 : 90);
    }
  });
  it("reads the pre-game baseline and six months of daily from a 180-day snapshot, and serves a 90-day snapshot as today", async () => {
    const f = await fixture(true);
    const dayOne = addDays(today(), -100);
    await db.gamePlayer.updateMany({ where: { gameId: f.gameId }, data: { dayOne: new Date(`${dayOne}T00:00:00Z`) } });
    await f.share(f.a, "resting-heart-rate-days.v0", true, false, 1, 180);
    await f.share(f.b, "resting-heart-rate-days.v0", true);
    const board = await f.read();
    expect(board?.window.from).toBe(addDays(today(), -89));
    const [mine, theirs] = board!.people.map(person => person.numbers.restingHeartRate);
    expect(mine).toMatchObject({ comparison: { sinceFirstGame: true,
      baseline: { from: addDays(dayOne, -60), through: addDays(dayOne, -1), days: 60 } } });
    expect(theirs).toMatchObject({ comparison: { sinceFirstGame: false, baseline: { from: board?.window.from, days: 7 } } });
    // Daily reaches back over whatever each share keeps: 180 days, or today's 90.
    for (const [number, days] of [[mine, 180], [theirs, 90]] as const) {
      if (number?.state !== "available") throw new Error("Expected a number");
      expect(number.daily).toHaveLength(days);
      expect(number.daily[0]?.date).toBe(addDays(today(), 1 - days));
    }
  });
  it("uses the latest chat-bound pair game; an unbound newer game doesn't hide the board", async () => {
    const f = await fixture(true);
    const newer = randomUUID(); games.push(newer);
    await db.game.create({ data: { id: newer, createdBy: f.a, wordsOwnerMemberId: f.a, maxPlayers: 2, status: "live", lengthDays: 7,
      terms: { v: 1, versions: [{ n: 1, fromDay: 0, schedule: { count: 3 }, stakes: [] }] }, termsWordsEncrypted: "synthetic",
      createdAt: new Date(Date.now() + 1000), players: { create: [f.a, f.b].map((memberId, seat) => ({ memberId, seat, timeZone: "UTC", joinedAt: new Date(), dayOne: new Date(`${today()}T00:00:00Z`) })) } } });
    expect(await f.read()).toMatchObject({ groupId: f.groupId });
    await db.game.update({ where: { id: newer }, data: { chatContainerMemberId: f.a } }); // no HostedGroup at this binding
    expect(await f.read()).toBeNull();
    await expect(savePairBoardSharing(f.a, f.b, { expectedMembershipId: null, numbers: [] })).rejects.toMatchObject({ httpStatus: 404 });
  });
  it("uses no-store routes, enforces kill switch and rejects malformed saves", async () => {
    const f = await fixture();
    const context = { params: Promise.resolve({ memberId: f.b }) };
    const request = f.request;
    const get = await GET(request(), context);
    expect(get.status).toBe(200); expect(get.headers.get("cache-control")).toContain("no-store");
    expect((await get.json()).board.membershipId).toBeNull();
    expect((await PUT(request({ numbers: [] }), context)).status).toBe(400);
    expect((await PUT(request({ expectedMembershipId: null, numbers: ["privateRank"] }), context)).status).toBe(400);
    process.env.MURPH_GAME_BOARD_ENABLED = "false";
    expect(await (await GET(request(), context)).json()).toEqual({ board: null });
    expect((await PUT(request({ expectedMembershipId: null, numbers: [] }), context)).status).toBe(404);
    process.env.MURPH_GAME_BOARD_ENABLED = "FALSE";
    expect((await (await GET(request(), context)).json()).board).not.toBeNull();
    await f.revoke();
    const denied = await GET(request(), context);
    expect(denied.status).toBe(401);
    expect(denied.headers.get("cache-control")).toContain("no-store");
  });
});
