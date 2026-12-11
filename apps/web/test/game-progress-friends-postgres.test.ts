import { readFile } from "node:fs/promises";
import { gameRecapEnvelopeSchema } from "@murphai/contracts/recap-show";
import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareTimeEntries, type TimeProposal } from "../src/lib/health-time/ledger";
import * as friendTime from "../src/lib/health-time/friends";
import * as receipts from "../src/lib/health-time/receipt";
import { recordHostedLaunchRequiredConsent, revokeHostedConsentScope } from "../src/lib/legal/consent";
import { getPrisma } from "../src/lib/prisma";
import { hostedAuthAdapter } from "../src/lib/better-auth/adapter";
import { readHostedAuthSession } from "../src/lib/better-auth/session";
import * as gameCrypto from "../src/lib/game/crypto";
import { runWithPrismaOperationTimings, type PrismaOperationTiming } from "../src/lib/prisma-operation-timing";
import { sealGameText } from "../src/lib/game/crypto";
import { lockGamePair } from "../src/lib/game/blocks";
import { friendsSchema } from "../src/lib/game/progress/contract";
import { openProgress, progressLookup, sealProgress } from "../src/lib/game/progress/crypto";
import { friendCohortIds } from "../src/lib/game/progress/friend-cohort";
import * as friendGames from "../src/lib/game/progress/friend-games";
import { readAwards, settleAwards } from "../src/lib/game/progress/awards";
import { removeRetiredProgressAwards } from "../scripts/migrations/remove-retired-progress-awards";
import * as inference from "../src/lib/game/progress/infer";

const mocks = vi.hoisted(() => ({ after: vi.fn(), auth: vi.fn() }));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: mocks.after }));
vi.mock("@/src/lib/game/http/auth", async original => ({
  ...await original<typeof import("../src/lib/game/http/auth")>(), requireGameMemberAuth: mocks.auth,
}));
import { GET } from "../app/api/game/v1/progress/friends/route";

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:127\.0\.0\.1|localhost):\d+\/murph_test_[a-z0-9_]+$/u.test(process.env.DATABASE_URL ?? "")) throw new Error("Friends proof needs an isolated loopback test database.");
const db = getPrisma();
const members: string[] = [], games: string[] = [];
const dayOne = new Date("2026-11-01T00:00:00Z");
const readFriends = () => GET(new Request("https://example.test/api/game/v1/progress/friends?measure=pushups.reps"));

async function member(name: string) {
  const id = randomUUID(); members.push(id);
  await db.hostedMember.create({ data: { id, billingStatus: "active" } });
  await db.gameProfile.create({ data: { memberId: id, timeZone: "UTC", createdAt: dayOne,
    firstNameEncrypted: (await sealGameText({ memberId: id, table: "game_profile", rowId: id, field: "first_name" }, name))! } });
  return id;
}

async function game(memberIds: string[], task: string) {
  const id = randomUUID(); games.push(id);
  const owner = memberIds[0];
  await db.game.create({ data: { id, createdBy: owner, wordsOwnerMemberId: owner, status: "live",
    terms: { v: 1, versions: [{ n: 1, fromDay: 0, schedule: { count: 7 }, stakes: [], checkInKind: "photo" }] },
    termsWordsEncrypted: (await sealGameText({ memberId: owner, table: "game", rowId: id, field: "terms_words" },
      JSON.stringify({ v: 1, versions: [{ n: 1, tasks: [], defaultTask: task, stakes: [] }] })))!,
    players: { create: memberIds.map((memberId, seat) => ({ memberId, seat, timeZone: "UTC", dayOne, joinedAt: dayOne })) },
  } });
  return id;
}

async function entry(gameId: string, memberId: string, dayIndex: number, count: number | null) {
  const id = randomUUID();
  await db.gameEntry.create({ data: { id, gameId, memberId, dayIndex, attempt: 1, kind: count === null ? "photo" : "reps",
    receivedAt: new Date(`2026-11-0${dayIndex + 1}T12:00:00Z`),
    payloadEncrypted: count === null ? null : await sealGameText({ memberId, table: "game_entry", rowId: id, field: "payload" },
      JSON.stringify({ exercise: "pushups", count, reps: [] })),
  } });
}

async function fixture(task: string) {
  const ava = await member("Ava"), leo = await member("Leo"), sam = await member("Sam");
  const shared = await game([ava, leo], "40 pushups");
  const other = await game([leo, sam], task);
  await entry(shared, ava, 0, 20); await entry(shared, ava, 1, 100); await entry(shared, leo, 0, 40);
  // Two dates for one phrase must schedule one classification owned by Leo.
  await entry(other, leo, 0, null); await entry(other, leo, 1, null);
  const adapter = hostedAuthAdapter(db)({});
  const dates = { createdAt: new Date(), updatedAt: new Date() }, token = randomUUID();
  await adapter.create({ model: "user", forceAllowId: true, data: {
    id: ava, email: `${ava}@example.test`, emailVerified: true, name: "", ...dates,
  } });
  await adapter.create({ model: "session", forceAllowId: true, data: {
    id: randomUUID(), userId: ava, token, expiresAt: new Date(Date.now() + 60_000), ...dates,
  } });
  const { session } = await readHostedAuthSession({ baseURL: "https://example.test", secret: "synthetic-session-proof-secret-for-tests",
    prisma: db, credential: token, transport: "native" });
  expect(session).not.toBeNull();
  const auth = { kind: "better-auth", ...session!, credential: token } as const;
  mocks.auth.mockResolvedValue(auth);
  return { ava, leo, shared, auth, sessionId: session!.sessionId };
}

function provider(proposed: inference.InferredMeasure) {
  const fetch = vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).endsWith("/decisions") ? {
    answers: ["amount", "stated", "activity"].map(name => ({ name, type: "predicate", probability: 1 })),
  } : { status: "completed", output: [], output_text: JSON.stringify(proposed) }));
  vi.spyOn(inference, "inferenceClient").mockReturnValue(new OpenAI({ apiKey: "synthetic", maxRetries: 0, fetch }));
  return fetch;
}

beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-16T12:00:00Z"));
  vi.stubEnv("OPENAI_API_KEY", "synthetic");
  vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 17).toString("base64url"));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(async () => {
  if (!enabled) return;
  await db.hostedGroup.deleteMany({ where: { ownerMemberId: { in: members } } });
  await db.hostedThreadContainer.deleteMany({ where: { ownerMemberId: { in: members } } });
  await db.game.deleteMany({ where: { id: { in: games } } });
  await db.hostedMember.deleteMany({ where: { id: { in: members } } });
});

it.skipIf(!enabled)("admits only present co-players and filters suspended partners from Progress", async () => {
  const viewer = await member("Viewer"), peer = await member("Peer"), outsider = await member("Outsider");
  const readIds = async () => (await friendCohortIds(viewer, db)).ids.sort();
  expect(await readIds()).toEqual([viewer]);

  const shared = await game([viewer, peer], "Balance drills");
  await db.game.update({ where: { id: shared }, data: { maxPlayers: 10 } });
  await db.gameInvitee.create({ data: { gameId: shared, seat: 2, memberId: outsider } });
  for (const memberId of [viewer, outsider]) {
    const gameId = await game([viewer, outsider], "Stretching");
    await db.gamePlayer.update({ where: { gameId_memberId: { gameId, memberId } }, data: { leftAt: dayOne } });
  }
  for (const status of ["negotiating", "void"]) {
    const id = await game([viewer, outsider], "Mobility");
    await db.game.update({ where: { id }, data: { status } });
  }
  expect(await readIds()).toEqual([viewer, peer].sort());
  await db.hostedMember.update({ where: { id: peer }, data: { suspendedAt: dayOne } });
  expect(await readIds()).toEqual([viewer]);
});

it.skipIf(!enabled)("retains an older settled partner across 500 more games with the same peer", async () => {
  const viewer = await member("Viewer"), oldest = await member("Earliest"), repeated = await member("Returning");
  const ids = Array.from({ length: 501 }, () => randomUUID());
  games.push(...ids);
  await db.game.createMany({ data: ids.map((id, index) => ({
    id, createdBy: viewer, wordsOwnerMemberId: viewer, status: "settled", createdAt: new Date(dayOne.getTime() + index * 1000),
    terms: {}, termsWordsEncrypted: "synthetic-sealed-terms",
  })) });
  await db.gamePlayer.createMany({ data: ids.flatMap((gameId, index) =>
    [viewer, index === 0 ? oldest : repeated].map((memberId, seat) => ({ gameId, memberId, seat, timeZone: "UTC", joinedAt: dayOne }))) });
  expect((await friendCohortIds(viewer, db)).ids.sort()).toEqual([viewer, oldest, repeated].sort());
});

it.skipIf(!enabled)("returns the required consent scopes for a signed-in Friends health reader", async () => {
  await fixture("12 pushups");
  const response = await GET(new Request("https://example.test/api/game/v1/progress/friends?measure=sleep"));
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "HOSTED_CONSENT_REQUIRED", retryable: false,
    details: { missingScopes: expect.arrayContaining(["launch.health-data"]) } } });
});

describe.skipIf(!enabled)("Friends deferred inference with PostgreSQL", () => {
  it("loads a bounded peer week while retaining the viewer's lifetime exercise catalog", async () => {
    const ids: string[] = [];
    for (const name of ["Ava", "Leo", "Priya", "Maya", "Nora"]) ids.push(await member(name));
    const text = "Nine lunges";
    for (const memberId of ids) {
      const lookup = progressLookup(memberId, "task", [inference.normalizeTask(text), "photo"]);
      await db.gameProgressTaskMeasure.create({ data: { memberId, lookup, measureEncrypted: await sealProgress({
        memberId, table: "game_progress_task_measure", rowId: lookup, field: "measure",
      }, { name: "lunges", unit: "reps", quantity: 9 }) } });
    }
    for (let round = 0; round < 6; round++) {
      const id = await game(ids, text);
      await db.game.update({ where: { id }, data: { maxPlayers: 10, lengthDays: 335 } });
      await db.$executeRaw`
        INSERT INTO game_entry (id, game_id, member_id, day_index, attempt, kind, received_at)
        SELECT gen_random_uuid()::text, game_id, member_id, day, 1, 'photo', day_one + day
        FROM game_player CROSS JOIN generate_series(0, 334) AS day WHERE game_id = ${id}`;
    }
    const result = await friendGames.readFriendGameSeries(ids, undefined, { viewer: ids[0], period: { from: "2026-11-08", to: "2026-11-14" } });
    expect(result.amounts.get(ids[0])).toHaveLength(6 * 335);
    for (const peer of ids.slice(1)) {
      const amounts = result.amounts.get(peer)!;
      expect(amounts).toHaveLength(6 * 7);
      expect(amounts.every(day => day.date >= "2026-11-08" && day.date <= "2026-11-14" && day.amount === 9)).toBe(true);
    }
  });
  it("migrates only encrypted retired awards across page boundaries and is idempotent", async () => {
    const ava = await member("Ava");
    await settleAwards(ava, [
      ...Array.from({ length: 105 }, (_, index) => ({ key: `streak:${index + 1}`, kind: "streak", measureId: null,
        subjectMemberId: null, on: "2026-11-01", data: { value: index + 1, page: "streak", evaluator: 1 } })),
      { key: "total:sleep:3600", kind: "total", measureId: "sleep", subjectMemberId: null, on: "2026-11-01", data: { value: 3600, page: "totals", evaluator: 1 } },
      { key: "health:vo2Max:1", kind: "health", measureId: "vo2Max", subjectMemberId: null, on: "2026-11-01", data: { level: 1, page: "health", evaluator: 1 } },
      { key: "total:steps:1000", kind: "total", measureId: "steps", subjectMemberId: null, on: "2026-11-01", data: { value: 1000, page: "totals", evaluator: 1 } },
      ...["total", "days", "landmark", "route", "health", "healthAge"].map(kind => ({ key: `sample:${kind}`, kind,
        measureId: "synthetic", subjectMemberId: null, on: "2026-11-01", data: { value: 100, page: "totals", evaluator: 1 } })),
    ], async () => {});
    const kept = await readAwards(ava);
    expect(kept.map(award => award.kind).sort()).toEqual(["days", "landmark", "route", "total", "total"]);
    expect(await removeRetiredProgressAwards()).toBe(109);
    expect(await readAwards(ava)).toEqual(kept);
    expect(await removeRetiredProgressAwards()).toBe(0);
    expect(await readAwards(ava)).toEqual(kept);
  });

  it.each([
    { task: "10 pushups", inferred: { name: "pushups", quantity: 10, unit: "reps" } as const, total: 60, points: [["2026-11-01", 50], ["2026-11-02", 60]] },
    { task: "Lights out by 11", inferred: { name: null, quantity: null, unit: "days" } as const, total: 40, points: [["2026-11-01", 40]] },
  ])("recovers $inferred.unit through Friends alone and settles once", async ({ task, inferred, total, points }) => {
    const { ava, leo } = await fixture(task), fetch = provider(inferred);
    const first = await readFriends();
    expect(first.status).toBe(200);
    const partial = friendsSchema.parse(await first.json());
    expect(partial.incomplete).toBe(false);
    expect(partial.rows.map(row => [row.memberId, row.total?.value])).toEqual([[ava, 120], [leo, 40]]);
    expect(await readAwards(ava)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.after).toHaveBeenCalledTimes(1);
    await mocks.after.mock.calls[0][0]();
    expect(fetch).toHaveBeenCalledTimes(2);
    const lookup = progressLookup(leo, "task", [inference.normalizeTask(task), "photo"]);
    const cache = await db.gameProgressTaskMeasure.findMany({ where: { memberId: { in: [ava, leo] } } });
    expect(cache).toHaveLength(1);
    expect(cache[0]).toMatchObject({ memberId: leo, lookup });
    expect(await openProgress({ memberId: leo, table: "game_progress_task_measure", rowId: lookup, field: "measure" }, cache[0].measureEncrypted))
      .toEqual({ ...inferred, v: inference.TASK_INFERENCE_VERSION });
    await expect(openProgress({ memberId: ava, table: "game_progress_task_measure", rowId: lookup, field: "measure" }, cache[0].measureEncrypted)).rejects.toThrow();
    const second = friendsSchema.parse(await (await readFriends()).json());
    expect(second.incomplete).toBe(false);
    expect(second.rows.map(row => [row.memberId, row.total?.value, row.rank])).toEqual([[ava, 120, 1], [leo, total, 2]]);
    expect(second.chart).toEqual([{ memberId: ava, points: [["2026-11-01", 20], ["2026-11-02", 120]] }, { memberId: leo, points }]);
    expect(JSON.stringify(second)).not.toContain(task);
    // Leo hasn't done pushups on three days, so passing him isn't a medal yet.
    expect(await readAwards(ava)).toEqual([]);
    await mocks.after.mock.calls[1][0]();
    const awards = await readAwards(ava);
    expect(awards).toEqual([]);
    expect(friendsSchema.parse(await (await readFriends()).json())).toEqual(second);
    await mocks.after.mock.calls[2][0]();
    expect(await readAwards(ava)).toEqual(awards);
    expect(mocks.after).toHaveBeenCalledTimes(3);
  });

  it("keeps the same phrase member-bound in one sequential batch", async () => {
    const { ava, leo, shared } = await fixture("40 pushups");
    await entry(shared, ava, 2, null);
    const fetch = provider({ name: "pushups", quantity: 40, unit: "reps" });
    expect((await readFriends()).status).toBe(200);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    await mocks.after.mock.calls[0][0]();
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/v1/responses", "/v1/decisions", "/v1/responses", "/v1/decisions",
    ]);
    const rows = await db.gameProgressTaskMeasure.findMany({ where: { memberId: { in: [ava, leo] } } });
    expect(rows).toHaveLength(2);
    for (const memberId of [ava, leo]) {
      const lookup = progressLookup(memberId, "task", ["40 pushups", "photo"]);
      const row = rows.find(row => row.memberId === memberId)!;
      expect(row.lookup).toBe(lookup);
      expect(await openProgress({ memberId, table: "game_progress_task_measure", rowId: lookup, field: "measure" }, row.measureEncrypted))
        .toEqual({ name: "pushups", quantity: 40, unit: "reps", v: inference.TASK_INFERENCE_VERSION });
    }
  });

  it("doesn't wait on a photo-only friend, then stores the read's inference and shows them", async () => {
    const { ava, leo } = await fixture("10 pushups");
    await db.gameEntry.deleteMany({ where: { memberId: leo, kind: "reps" } });
    const fetch = provider({ name: "pushups", quantity: 10, unit: "reps" });
    const first = friendsSchema.parse(await (await readFriends()).json());
    expect(first.incomplete).toBe(false);
    // Leo's photo isn't read yet: he joins the board once it is, never at 0.
    expect(first.rows.map(row => [row.memberId, row.total?.value])).toEqual([[ava, 120]]);
    expect(first.pills.map(pill => pill.id)).toContain("pushups.reps");
    expect(await readAwards(ava)).toEqual([]);
    await mocks.after.mock.calls[0][0]();
    expect(fetch).toHaveBeenCalledTimes(2);
    const lookup = progressLookup(leo, "task", ["10 pushups", "photo"]);
    const row = await db.gameProgressTaskMeasure.findUniqueOrThrow({ where: { memberId_lookup: { memberId: leo, lookup } } });
    expect(await openProgress({ memberId: leo, table: "game_progress_task_measure", rowId: lookup, field: "measure" }, row.measureEncrypted))
      .toEqual({ name: "pushups", quantity: 10, unit: "reps", v: inference.TASK_INFERENCE_VERSION });
    const second = friendsSchema.parse(await (await readFriends()).json());
    expect(second.rows.map(row => [row.memberId, row.total?.value])).toEqual([[ava, 120], [leo, 20]]);
    expect(JSON.stringify(second)).not.toContain("10 pushups");
    expect(await db.gameProgressTaskMeasure.count({ where: { memberId: leo } })).toBe(1);
  });

  it.each(["departure", "block", "session"])("writes no cache when %s removes authority during classification", async loss => {
    const { ava, leo, shared, sessionId } = await fixture("10 pushups");
    provider({ name: "pushups", quantity: 10, unit: "reps" });
    expect((await readFriends()).status).toBe(200);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    const seal = await import("../src/lib/game/progress/crypto");
    const originalSeal = seal.sealProgressMany;
    vi.spyOn(seal, "sealProgressMany").mockImplementation(async (...args) => {
      const encrypted = await originalSeal(...args);
      await db.$transaction(async tx => {
        await lockGamePair(tx, ava, leo);
        if (loss === "departure") await tx.gamePlayer.update({ where: { gameId_memberId: { gameId: shared, memberId: leo } }, data: { leftAt: new Date() } });
        else if (loss === "block") await tx.gameBlock.create({ data: { blockerMemberId: leo, blockedMemberId: ava } });
        else await tx.hostedAuthRecord.delete({ where: { model_id: { model: "session", id: sessionId } } });
      });
      return encrypted;
    });
    await expect(mocks.after.mock.calls[0][0]()).rejects.toMatchObject({ code: loss === "session" ? "UNAUTHENTICATED" : "PROGRESS_FRIENDS_CHANGED" });
    expect(await db.gameProgressTaskMeasure.count({ where: { memberId: { in: [ava, leo] } } })).toBe(0);
    expect(await readAwards(ava)).toEqual([]);
  });

  it("reclassifies a friend's legacy digit-bearing days cache row once via CAS update", async () => {
    const { ava, leo } = await fixture("10pushups");
    const lookup = progressLookup(leo, "task", [inference.normalizeTask("10pushups"), "photo"]);
    await db.gameProgressTaskMeasure.create({ data: { memberId: leo, lookup, measureEncrypted: await sealProgress({
      memberId: leo, table: "game_progress_task_measure", rowId: lookup, field: "measure",
    }, { name: "pushups", quantity: null, unit: "days" }) } });
    const fetch = provider({ name: "pushups", quantity: 10, unit: "reps" });

    const first = friendsSchema.parse(await (await readFriends()).json());
    expect(first.rows.map(row => [row.memberId, row.total?.value])).toEqual([[ava, 120], [leo, 40]]);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    await mocks.after.mock.calls[0][0]();
    expect(fetch).toHaveBeenCalledTimes(2);
    const row = await db.gameProgressTaskMeasure.findUniqueOrThrow({ where: { memberId_lookup: { memberId: leo, lookup } } });
    expect(await openProgress({ memberId: leo, table: "game_progress_task_measure", rowId: lookup, field: "measure" }, row.measureEncrypted))
      .toEqual({ name: "pushups", quantity: 10, unit: "reps", v: inference.TASK_INFERENCE_VERSION });

    const second = friendsSchema.parse(await (await readFriends()).json());
    expect(second.rows.map(row => [row.memberId, row.total?.value])).toEqual([[ava, 120], [leo, 60]]);
    expect(mocks.after).toHaveBeenCalledTimes(2); // settlement only, no second inference
    await mocks.after.mock.calls[1][0]();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe.skipIf(!enabled)("Friends Time on PostgreSQL", () => {
  async function pair({ emptyPeer = false } = {}) {
    vi.stubEnv("MURPH_GAME_ENABLED", "true");
    const { ava: viewer, leo: peer, shared, auth } = await fixture("Fixture drill");
    const people = [viewer, peer], room = randomUUID();
    for (const memberId of people) {
      for (const scope of ["launch.legal", "launch.health-data"] as const) {
        await recordHostedLaunchRequiredConsent({ memberId, scope, prisma: db });
      }
    }
    await db.hostedMember.create({ data: { id: room } });
    members.push(room);
    await db.hostedThreadContainer.create({ data: { memberId: room, ownerMemberId: viewer,
      participants: { create: people.map(participantMemberId => ({ participantMemberId,
        handleLookupKey: randomUUID(), firstSeenAt: dayOne, lastSeenAt: dayOne })) } } });
    await db.hostedGroup.create({ data: { id: randomUUID(), ownerMemberId: viewer, runtimeMemberId: room,
      members: { create: people.map(memberId => ({ id: randomUUID(), memberId })) } } });
    await db.game.update({ where: { id: shared }, data: { chatContainerMemberId: room } });

    const pin = (weekStart: string): TimeProposal => ({ kind: "week_pin", version: 1, state: {}, weekStart });
    const triple = (value: number): [0, number, number] => [0, value, value];
    const prices = (amount: number) => ({ standard: triple(amount), personal: triple(98765), reference: triple(54321),
      catalogVersion: "sample", modelVersion: "sample" });
    const occurrence = (amount: number, key: string): TimeProposal => ({
      ...prices(amount), kind: "occurrence", day: "2026-11-16", settlement: { version: 1, state: {} },
      class: key, dose: 1, unit: "sample", sourceKind: "sample", sourceId: randomUUID(),
    });
    const seal = (weekStart: string, amount: number): TimeProposal => ({
      ...prices(amount), kind: "week_seal", weekStart, settlement: { version: 1, state: {} },
    });
    await db.$transaction(await prepareTimeEntries(viewer, 0, [
      pin("2026-10-19"), seal("2026-10-19", 7200), pin("2026-11-16"), occurrence(12047, "first"),
    ]));
    if (!emptyPeer) await db.$transaction(await prepareTimeEntries(peer, 0, [
      pin("2026-11-09"), pin("2026-11-16"), occurrence(11700, "first"), occurrence(347, "second"), seal("2026-11-09", 2700),
    ]));
    const daily = async (ids: string[]) => {
      const disclose = await friendTime.prepareFriendTimeDays(auth, ids, { to: "2026-11-16" }, new AbortController().signal);
      return (await disclose()).days;
    };
    return { viewer, peer, shared, room, daily, sessionId: auth.sessionId };
  }

  const rawBoard = async (query: string): Promise<unknown> => {
    const response = await GET(new Request(`https://example.test/api/game/v1/progress/friends?measure=time&${query}`));
    expect(response.status).toBe(200);
    return response.json();
  };
  const board = async (query: string) => friendsSchema.parse(await rawBoard(query));

  it.each([false, true])("sums the two local windows and rechecks consent after decrypt (receipt failure %s)", async failed => {
    const { viewer, peer } = await pair();
    const windows = [
      { memberId: viewer, from: "2026-11-16", to: "2026-11-17" },
      { memberId: peer, from: "2026-11-15", to: "2026-11-16" },
    ];
    expect(await friendTime.readRecapTime(windows)).toEqual({ memberIds: [viewer, peer], amount: 26794 });
    expect(await friendTime.readRecapTime(windows.slice(1))).toBeUndefined();
    const open = receipts.openTimeReceipts;
    vi.spyOn(receipts, "openTimeReceipts").mockImplementationOnce(async (...args) => {
      const opened = await open(...args);
      await revokeHostedConsentScope({ memberId: viewer, scope: "launch.health-data", prisma: db });
      if (failed) throw new Error("Receipt unavailable");
      return opened;
    });
    expect(await friendTime.readRecapTime(windows)).toBeUndefined();
    expect(await friendTime.recapTimeVisible([viewer, peer])).toBe(false);
  });

  it("withdraws a settled page, video parts and chat video together on loss of the Time audience", async () => {
    const { viewer, peer, shared, room } = await pair();
    const { readGame } = await import("../src/lib/game/service");
    const { isRecapVideoCurrent, readAuthorizedRecapAsset } = await import("../src/lib/game/recap-asset-access");
    const stored = gameRecapEnvelopeSchema.parse(JSON.parse(await readFile(
      new URL("../../../packages/contracts/fixtures/recap-show/envelope-video.json", import.meta.url), "utf8")));
    const time = await friendTime.readRecapTime([viewer, peer].map(memberId => ({ memberId, from: "2026-11-16", to: "2026-11-16" })));
    expect(time?.amount).toBe(24094);
    const video = { ...stored.video!, references: [] };
    const recapEncrypted = await sealGameText({ memberId: viewer, table: "game", rowId: shared, field: "recap" },
      JSON.stringify({ ...stored, time, video }));
    await db.game.update({ where: { id: shared }, data: { status: "settled", settledAt: new Date(), recapEncrypted } });
    const show = async () => (await readGame(shared, viewer))?.recap?.show;
    const identity = { gameId: shared, generationId: stored.generationId, hash: video.hash };
    expect((await show())?.pages.find(page => page.kind === "time")).toMatchObject(time!);
    expect(await isRecapVideoCurrent(identity)).toBe(true);
    await db.hostedThreadContainerParticipant.updateMany({ where: { containerMemberId: room, participantMemberId: peer },
      data: { removedAt: new Date() } });
    const hidden = await show();
    expect(hidden?.pages.at(-1)?.kind).toBe("result");
    expect(hidden?.pages.some(page => page.kind === "time")).toBe(false);
    expect(hidden?.video).toBeUndefined();
    expect(await isRecapVideoCurrent(identity)).toBe(false);
    expect(await readAuthorizedRecapAsset({ ...identity, memberId: viewer, slot: "video-0" })).toBeNull();
  });

  it("withholds the pair total when either seat has no visible earnings", async () => {
    const { viewer, peer } = await pair({ emptyPeer: true });
    const seats = [viewer, peer].map(memberId => ({ memberId, from: "2026-11-16", to: "2026-11-16" }));
    expect(await friendTime.readRecapTime(seats)).toBeUndefined();
    expect(await friendTime.readRecapTime(seats.reverse())).toBeUndefined();
    expect(await friendTime.readRecapTime(seats.map(seat => ({ ...seat, to: "2026-11-19", from: "2026-11-19" })))).toBeUndefined();
  });

  it("opens only standard daily sums for a pair without grants and ranks each calendar window", async () => {
    const { viewer, peer, daily } = await pair();
    const stranger = await member("Outside");
    expect(await daily([peer, stranger])).toEqual(new Map([
      [peer, [{ date: "2026-11-15", amount: 2700 }, { date: "2026-11-16", amount: 12047 }]], [stranger, null],
    ]));
    const week = await board("range=week&warm=exercises");
    expect(week.rows.map(row => [row.memberId, row.rank, row.total])).toEqual([viewer, peer].map(id =>
      [id, 1, { value: 12047, text: "3h 20m", unit: "seconds" }]));
    expect(week.shareAsk).toBe(false);
    expect(week.warmBoards).toBeUndefined();
    expect(week.challenge).toBeNull();
    expect(week.chart).toEqual([viewer, peer].map(memberId => ({ memberId, points: [["2026-11-16", 12047]] })));
    const month = await board(`range=month&with=${peer}`);
    expect(month.rows.map(row => [row.memberId, row.rank, row.total?.value])).toEqual([[peer, 1, 14747], [viewer, 2, 12047]]);
    const all = await board("range=all");
    expect(all.rows.map(row => [row.memberId, row.rank, row.total?.value])).toEqual([[viewer, 1, 19247], [peer, 2, 14747]]);
    const prior = await board("range=week&back=1");
    expect(prior.rows.find(row => !row.me)?.total).toEqual({ value: 2700, unit: "seconds", text: "45m" });
    expect(prior.rows.find(row => row.me)).toMatchObject({ private: false, rank: null, total: null });
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it.each(["consent", "block", "departure", "room", "games disabled", "session", "viewer consent"])(
    "checks %s at disclosure after the ledger helper returns", async loss => {
      const { viewer, peer, shared, room, sessionId } = await pair();
      const read = friendTime.prepareFriendTimeDays;
      const loaded = vi.spyOn(friendTime, "prepareFriendTimeDays").mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        if (loss === "consent" || loss === "viewer consent") await revokeHostedConsentScope({
          memberId: loss === "consent" ? peer : viewer, scope: "launch.health-data", prisma: db,
        });
        if (loss === "block") await db.gameBlock.create({ data: { blockerMemberId: peer, blockedMemberId: viewer } });
        if (loss === "departure") await db.gamePlayer.update({
          where: { gameId_memberId: { gameId: shared, memberId: peer } }, data: { leftAt: new Date() },
        });
        if (loss === "room") await db.hostedThreadContainerParticipant.update({
          where: { containerMemberId_participantMemberId: { containerMemberId: room, participantMemberId: peer } }, data: { removedAt: new Date() },
        });
        if (loss === "games disabled") vi.stubEnv("MURPH_GAME_ENABLED", "false");
        if (loss === "session") await db.hostedAuthRecord.delete({ where: { model_id: { model: "session", id: sessionId } } });
        return result;
      });
      const response = await GET(new Request(`https://example.test/api/game/v1/progress/friends?measure=time&range=week&with=${peer}`));
      expect(loaded).toHaveBeenCalledOnce();
      if (["room", "consent"].includes(loss)) {
        expect(response.status).toBe(200);
        const result = friendsSchema.parse(await response.json());
        expect(result.rows.find(row => !row.me)).toMatchObject({ private: true, rank: null, total: null });
        expect(result.chart.map(line => line.memberId)).toEqual([viewer]);
      } else {
        expect(response.status).toBe(loss === "session" ? 401 : loss === "viewer consent" ? 403 : 404);
      }
    });

  it("returns identical complete Rankings and Numbers responses for empty and withdrawn peers", async () => {
    const { viewer, peer, daily } = await pair({ emptyPeer: true });
    expect((await daily([peer])).get(peer)).toEqual([]);
    const both = () => Promise.all(["", `&with=${peer}`].map(withPeer => rawBoard("range=week" + withPeer)));
    const empty = await both();
    await revokeHostedConsentScope({ memberId: peer, scope: "launch.health-data", prisma: db });
    expect(await both()).toEqual(empty);
    for (const body of empty) {
      const result = friendsSchema.parse(body);
      expect(result.rows.find(row => !row.me)).toMatchObject({ private: true, rank: null, total: null });
      expect(result.chart.map(line => line.memberId)).toEqual([viewer]);
    }
  });

  it("checks the same room queries for an empty or withdrawn peer", async () => {
    const { peer } = await pair({ emptyPeer: true });
    const counts = async () => {
      const ops: PrismaOperationTiming[] = [];
      await runWithPrismaOperationTimings(ops, () => board(`range=week&with=${peer}`));
      return ["Game.findMany", "HostedGroup.findMany", "HostedThreadContainer.findMany"]
        .map(key => ops.filter(op => op.key === key).length);
    };
    const empty = await counts();
    expect(empty.every(n => n >= 2)).toBe(true);
    await revokeHostedConsentScope({ memberId: peer, scope: "launch.health-data", prisma: db });
    expect(await counts()).toEqual(empty);
  });

  it("keeps a failed receipt local to a peer who withdraws before disclosure", async () => {
    const { viewer, peer } = await pair();
    const open = receipts.openTimeReceipts;
    vi.spyOn(receipts, "openTimeReceipts").mockImplementation(async (id, ...args) => {
      if (id !== peer) return open(id, ...args);
      await revokeHostedConsentScope({ memberId: peer, scope: "launch.health-data", prisma: db });
      throw new Error("Unreadable fixture receipt");
    });
    const result = await board("range=week");
    expect(result.rows.find(row => !row.me)).toMatchObject({ private: true, rank: null, total: null });
    expect(result.chart.map(line => line.memberId)).toEqual([viewer]);
  });

  it("opens only the selected pair's profile names on Numbers", async () => {
    const { viewer, peer } = await pair();
    const others = await Promise.all(Array.from({ length: 8 }, (_, i) => member(`Extra ${i}`)));
    await game([viewer, ...others], "Fixture drill");
    const open = vi.spyOn(gameCrypto, "openGameTexts");
    await board(`range=week&with=${peer}`);
    const names = open.mock.calls.flatMap(([rows]) => rows.filter(r => r.table === "game_profile").map(r => r.memberId));
    expect(names.sort()).toEqual([viewer, peer].sort());
  });

  it("switches from an exercise to Time and directly back with the same catalog", async () => {
    await pair();
    const exercise = async () => friendsSchema.parse(await (await readFriends()).json());
    const first = await exercise();
    mocks.after.mockClear();
    const result = await board("range=month&warm=exercises");
    expect(result.pills).toEqual(first.pills);
    expect(result.pills.map(pill => pill.id)).toContain("pushups.reps");
    expect(result.warmBoards).toBeUndefined();
    expect(mocks.after).not.toHaveBeenCalled();
    expect((await exercise()).pills).toEqual(result.pills);
  });

  it("fails the board on an unreadable counted receipt and rechecks the viewer after opening", async () => {
    const { viewer, peer, daily } = await pair();
    await db.healthTimeEntry.updateMany({ where: { memberId: peer, kind: "week_seal" }, data: { receiptEncrypted: "invalid" } });
    const response = await GET(new Request("https://example.test/api/game/v1/progress/friends?measure=time&range=all"));
    expect(response.status).toBe(503);
    await expect(daily([peer])).rejects.toThrow();
    const open = receipts.openTimeReceipts;
    vi.spyOn(receipts, "openTimeReceipts").mockImplementationOnce(async (...args) => {
      const rows = await open(...args);
      await revokeHostedConsentScope({ memberId: viewer, scope: "launch.health-data", prisma: db });
      return rows;
    });
    await expect(daily([viewer])).rejects.toMatchObject({ code: "HOSTED_CONSENT_REQUIRED" });
  });
});
