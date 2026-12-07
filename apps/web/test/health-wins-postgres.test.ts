import { randomUUID } from "node:crypto";
import { createBrowserVaultQueryClient } from "@murphai/query/browser-replica-client";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PUT as saveActivity } from "../app/api/game/v1/health/activities/[id]/route";
import { POST as previewActivity } from "../app/api/game/v1/health/activities/cards/route";
import { GET as pinCandidates } from "../app/api/game/v1/health/me/pin-candidates/route";
import { PUT as pin } from "../app/api/game/v1/health/me/pins/route";
import { readAwards, settleAwards } from "../src/lib/game/progress/awards";
import { gameWinInputs } from "../src/lib/health-wins/game-inputs";
import { GET as notifications } from "../app/api/game/v1/health/notifications/route";
import { GET as unread } from "../app/api/game/v1/health/notifications/unread/route";
import { POST as seen } from "../app/api/game/v1/health/notifications/seen/route";
import { profileFactorLookupKeys } from "../src/lib/hosted-onboarding/contact-privacy-core";
import { prepareHealthProfileExport } from "../src/lib/health-profile/export";
import { GET as wins } from "../app/api/game/v1/health/wins/route";
import { POST as change } from "../app/api/game/v1/health/wins/[id]/change/route";
import { freezeHealthSelections, prepareHealthCandidates } from "../src/lib/health-wins/card-options";
import { generateHealthWins, type CardSpec, type HealthWinsInput } from "../src/lib/health-wins/engine";
import * as inputs from "../src/lib/health-wins/inputs";
import * as companion from "../src/lib/device-sync/companion-numbers";
import { GET as profile } from "../app/api/game/v1/health/people/[memberId]/profile/route";
import { prepareTimeEntries, type TimeProposal } from "../src/lib/health-time/ledger";
import { receiptBinding } from "../src/lib/health-time/receipt";
import { recorderSourceId } from "../src/lib/health-time/workout-source";
import { GET as ownerTime } from "../app/api/game/v1/health/time/route";
import { GET as feed } from "../app/api/game/v1/health/feed/route";
import { GET as photo } from "../app/api/game/v1/health/photos/[id]/route";
import { POST as post } from "../app/api/game/v1/health/posts/route";
import { DELETE as deletePost, GET as openPost, PATCH as editPost } from "../app/api/game/v1/health/posts/[id]/route";
import { GET as seeYours } from "../app/api/game/v1/health/posts/[id]/see-yours/route";
import { DELETE as uncheer, PUT as cheer } from "../app/api/game/v1/health/posts/[id]/cheer/route";
import { GET as comments, POST as comment } from "../app/api/game/v1/health/posts/[id]/comments/route";
import { DELETE as deleteComment } from "../app/api/game/v1/health/comments/[id]/route";
import { GET as listHides } from "../app/api/game/v1/health/hides/route";
import { DELETE as unhide, PUT as hide } from "../app/api/game/v1/health/hides/[memberId]/route";
import { serializeHostedNativeSessionToken } from "../src/lib/better-auth/transport";
import * as applePush from "../src/lib/apple-push/send";
import * as board from "../src/lib/game/board";
import * as gameCrypto from "../src/lib/game/crypto";
import * as moderation from "../src/lib/game/moderation";
import { GET as readPainting } from "../app/api/game/v1/health/posts/[id]/painting/route";
import { POST as migrateImages } from "../app/api/ops/image-migration/route";
import { POST as repaintRuns } from "../app/api/ops/run-paintings/route";
import { encodePolyline } from "../src/lib/game/progress/route-geometry";
import * as audience from "../src/lib/health-wins/audience";
import * as crypto from "../src/lib/health-wins/crypto";
import { recordHostedLaunchRequiredConsent, revokeHostedConsentScope } from "../src/lib/legal/consent";
import { getPrisma } from "../src/lib/prisma";
import { issueHostedAppSession } from "./support/hosted-auth-session";
import { experimentReplica, nightlySleepReplica } from "./support/health-win-experiment-replica";

const deferred = vi.hoisted(() => [] as Array<() => Promise<void>>);
const imageControl = vi.hoisted(() => ({ putPrivateImage: vi.fn(), privateImageDelivery: vi.fn(), purgePrivateImage: vi.fn() }));
vi.mock("../src/lib/hosted-execution/control", () => ({ readHostedExecutionControlClientIfConfigured: () => imageControl }));
const delivery = { url: "https://imagedelivery.net/example/photo?sig=test&exp=1", expiresAt: "2032-04-01T12:00:00Z" };
const readPhotoObject = vi.hoisted(() => vi.fn());
const purgePhotoObject = vi.hoisted(() => vi.fn());
vi.mock("next/server", async original => ({ ...await original<object>(), after: (task: () => Promise<void>) => deferred.push(task) }));
vi.mock("../src/lib/hosted-ops/access", () => ({ requireHostedOpsRequestAccess: vi.fn() }));
vi.mock("../src/lib/game/progress/media-store", async original => ({
  ...await original<object>(), progressMediaStore: () => ({ readProgressPic: readPhotoObject }), purgeProgressMedia: purgePhotoObject,
}));

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:127\.0\.0\.1|localhost):\d+\/murph_test(?:_[a-z0-9_]+)?$/u.test(process.env.DATABASE_URL ?? "")) {
  throw new Error("Health feed proofs require an isolated loopback test database.");
}
const db = getPrisma();
const games: string[] = [];
const members: string[] = [];
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const memberContext = (memberId: string) => ({ params: Promise.resolve({ memberId }) });

async function person(firstName = "Finch") {
  const id = randomUUID();
  members.push(id);
  await db.hostedMember.create({ data: { id, billingStatus: "active" } });
  const firstNameEncrypted = await gameCrypto.sealGameText({ table: "game_profile", memberId: id, rowId: id, field: "first_name" }, firstName);
  await db.gameProfile.create({ data: { memberId: id, timeZone: "UTC", firstNameEncrypted: firstNameEncrypted! } });
  for (const scope of ["launch.legal", "launch.health-data"] as const) {
    await recordHostedLaunchRequiredConsent({ memberId: id, scope, prisma: db });
  }
  const { token, sessionId } = await issueHostedAppSession({ memberId: id });
  return { id, sessionId, request(path: string, method = "GET", body?: object) {
    return new Request(`https://example.test/api/game/v1/health/${path}`, {
      method, headers: { authorization: `Bearer ${serializeHostedNativeSessionToken(token)}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
  } };
}
type Person = Awaited<ReturnType<typeof person>>;

async function pair(first: Person, second: Person) {
  const id = randomUUID();
  games.push(id);
  await db.game.create({ data: {
    id, createdBy: first.id, wordsOwnerMemberId: first.id, status: "settled", terms: {}, termsWordsEncrypted: "unused",
    players: { create: [first, second].map((player, seat) => ({ memberId: player.id, seat, timeZone: "UTC", dayOne: new Date(), joinedAt: new Date() })) },
  } });
  return id;
}

/** Seal the pair's task and prize words as a created game holds them. */
async function sealPrize(gameId: string, owner: Person, stakes: { key: string; item: string }[]) {
  const words = { v: 1, versions: [{ n: 1, stakes, tasks: [{ seat: 0, text: "20 squats" }, { seat: 1, text: "20 squats" }] }] };
  const termsWordsEncrypted = await gameCrypto.sealGameText({ table: "game", field: "terms_words", memberId: owner.id, rowId: gameId },
    JSON.stringify(words));
  await db.game.update({ where: { id: gameId }, data: { termsWordsEncrypted: termsWordsEncrypted! } });
}

async function share(author: Person) {
  const id = randomUUID();
  const body = { id, caption: "Found a quiet path today." };
  const create = () => post(author.request("posts", "POST", body));
  expect((await create()).status).toBe(200);
  expect((await create()).status).toBe(200);
  expect(await db.healthPost.count({ where: { id } })).toBe(1);
  return id;
}

const readPost = (who: Person, id: string, query = "") => openPost(who.request(`posts/${id}${query}`), context(id));

function insulinReading(value: number, today: string): HealthWinsInput {
  return {
    member: { today, age: 42, sex: "female", wearableProvider: null },
    labs: [{ analyte: "insulin", value, unit: "µIU/mL", date: today, fasting: true }],
  };
}

async function frozenLabPost(author: Person, option = "original", legacy = false) {
  const today = new Date().toISOString().slice(0, 10);
  const input = insulinReading(3.4, today);
  const candidates = prepareHealthCandidates(author.id, generateHealthWins(input));
  const cardId = candidates[0].id, postId = randomUUID();
  const [card] = freezeHealthSelections(candidates, [{ candidateId: cardId, option }]);
  if (legacy && "measure" in card.spec) delete card.spec.measure;
  const cardsEncrypted = await crypto.sealHealthTexts([{
    memberId: author.id, table: "health_post", rowId: postId, field: "card:0", value: JSON.stringify(card),
  }]);
  await db.healthPost.create({ data: { id: postId, authorMemberId: author.id, cardsEncrypted } });
  return { postId, card, cardsEncrypted, read(who: Person, selector = cardId) {
    return seeYours(who.request(`posts/${postId}/see-yours?card=${selector}`), context(postId));
  } };
}

type CommentFields = { visibility?: "everyone" | "poster"; replyTo?: string };

function submitComment(who: Person, postId: string, id: string, fields: CommentFields = {}) {
  return comment(who.request(`posts/${postId}/comments`, "POST", { id, body: "The practice log is ready.", ...fields }), context(postId));
}

async function addComment(who: Person, postId: string, fields?: CommentFields) {
  const id = randomUUID();
  const response = await submitComment(who, postId, id, fields);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id });
  return id;
}

type PageComment = { id: string; parentId: string | null; recipientMemberId: string | null; recipientFirstName: string | null };
async function commentPage(who: Person, postId: string, cursor?: string) {
  const query = cursor ? "?cursor=" + encodeURIComponent(cursor) : "";
  const response = await comments(who.request(`posts/${postId}/comments${query}`), context(postId));
  expect(response.status).toBe(200);
  const page: { comments: PageComment[]; ancestors: { id: string }[]; nextCursor: string | null } = await response.json();
  return page;
}
async function readComments(who: Person, postId: string) {
  return (await commentPage(who, postId)).comments;
}

async function captureCommentPushes(people: Person[]) {
  const tokens = new Map(people.map(who => [who.id, randomUUID().replaceAll("-", "").repeat(2)]));
  await db.companionPushRoute.createMany({ data: people.map(who => ({
    userId: who.id, gameSessionId: who.sessionId, installationId: randomUUID(), token: tokens.get(who.id)!,
    environment: "development", topic: "ai.withmurph.app.dev", alertsAllowed: true, updatedAt: new Date(),
  })) });
  vi.spyOn(applePush, "prepareApplePushProviderToken").mockResolvedValue({ value: "fixture", issuedAt: Date.now() });
  const sends = vi.spyOn(applePush, "sendApplePush").mockResolvedValue("sent");
  return async (postId: string, commentId: string, targets: [Person, "reply" | "comment"][]) => {
    for (const task of deferred.splice(0)) await task();
    const requests = sends.mock.calls.map(([request]) => request);
    expect(requests).toHaveLength(targets.length);
    for (const [who, reason] of targets) expect(requests).toContainEqual(expect.objectContaining({
      target: expect.objectContaining({ token: tokens.get(who.id) }),
      data: { notification: "health_comment", postId, commentId },
      message: { kind: "alert", body: reason === "reply" ? "Someone replied to your comment." : "You have a new comment on your post." },
    }));
    sends.mockClear();
  };
}

async function commentIds(who: Person, postId: string) {
  return (await readComments(who, postId)).map(item => item.id);
}

describe.skipIf(!enabled)("health routes with native sessions and PostgreSQL", () => {
  beforeEach(() => {
    imageControl.privateImageDelivery.mockReset().mockResolvedValue(delivery);
    imageControl.putPrivateImage.mockReset();
    imageControl.purgePrivateImage.mockReset();
    purgePhotoObject.mockReset();
    vi.stubEnv("HOSTED_BETTER_AUTH_SECRET", Buffer.alloc(32, 41).toString("base64url"));
    vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 42).toString("base64url"));
    vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", "https://example.test");
  });
  afterEach(async () => {
    await db.game.deleteMany({ where: { id: { in: games.splice(0) } } });
    await db.hostedMember.deleteMany({ where: { id: { in: members.splice(0) } } });
    deferred.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("shows settled recorder seconds only to the owner, including a payment through a workout alias", async () => {
    const owner = await person(), friend = await person();
    await pair(owner, friend);
    const day = "2031-02-03";
    const activities = [owner, owner, owner, friend].map(person => ({
      id: randomUUID(), postId: randomUUID(), memberId: person.id, day, summaryEncrypted: "unused",
    }));
    await db.healthPost.createMany({ data: activities.map(a => ({ id: a.postId, authorMemberId: a.memberId })) });
    await db.healthActivity.createMany({ data: activities });
    const [direct, copy, zero, peer] = activities;
    const device = randomUUID();
    const interval = (hour: number): [number, number] => {
      const start = Date.parse(day) + hour * 3_600_000;
      return [start, start + 600_000];
    };
    const occurrence = (sourceId: string, amount: number, hour: number): TimeProposal => ({
      kind: "occurrence", day, class: "running", dose: 10, unit: "min", sourceKind: "workout", sourceId,
      modelVersion: "fixture", catalogVersion: "fixture", standard: [0, amount, amount + 1],
      settlement: { version: 1, state: { fact: { interval: interval(hour), run: true } } },
    });
    const pin: TimeProposal = { kind: "week_pin", weekStart: day, version: 1, state: {} };
    await db.$transaction(await prepareTimeEntries(owner.id, 0, [pin, occurrence(recorderSourceId(direct.id), 73, 8),
      occurrence(device, 149, 14), { kind: "workout_alias", day, copyId: recorderSourceId(copy.id), occurrenceId: device, interval: interval(14) },
      occurrence(recorderSourceId(zero.id), 0, 19)]));
    await db.$transaction(await prepareTimeEntries(friend.id, 0, [pin, occurrence(recorderSourceId(peer.id), 211, 9)]));

    const reads = vi.spyOn(db.healthTimeEntry, "findMany");
    async function posts(who: Person) {
      const response = await feed(who.request("feed"));
      expect(response.status).toBe(200);
      const page: { posts: { id: string; time?: { amount: number } }[] } = await response.json();
      return new Map(page.posts.map(post => [post.id, post]));
    }
    const own = await posts(owner);
    expect(own.size).toBe(4);
    expect(own.get(direct.postId)?.time).toEqual({ amount: 73 });
    expect(own.get(copy.postId)?.time).toEqual({ amount: 149 });
    expect(own.get(zero.postId)).not.toHaveProperty("time");
    expect(own.get(peer.postId)).not.toHaveProperty("time");
    expect(reads).toHaveBeenCalledTimes(2);
    const other = await posts(friend);
    expect(other.size).toBe(4);
    expect(other.get(peer.postId)?.time).toEqual({ amount: 211 });
    expect(other.get(copy.postId)).not.toHaveProperty("time");
    expect(reads).toHaveBeenCalledTimes(3);

    const receipt = await db.healthTimeEntry.findFirstOrThrow({ where: { memberId: owner.id, kind: "workout_alias" } });
    const [malformed] = await crypto.sealHealthTexts([{
      ...receiptBinding(owner.id, receipt.lookup, day, receipt.kind), value: "{}",
    }]);
    const where = { memberId_lookup: { memberId: owner.id, lookup: receipt.lookup } };
    await db.healthTimeEntry.update({ where, data: { receiptEncrypted: malformed } });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const degraded = await posts(owner);
    expect([...degraded.keys()]).toEqual([...own.keys()]);
    for (const post of degraded.values()) expect(post).not.toHaveProperty("time");
    expect(warning.mock.calls).toEqual([["Time amounts omitted from health feed."]]);
    await db.healthTimeEntry.update({ where, data: { receiptEncrypted: receipt.receiptEncrypted } });

    const open = crypto.openHealthTexts;
    vi.spyOn(crypto, "openHealthTexts").mockImplementation(async (entries, signal) => {
      if (entries.some(entry => entry.table === "health_time_entry")) {
        await revokeHostedConsentScope({ memberId: owner.id, scope: "launch.health-data", prisma: db });
      }
      return open(entries, signal);
    });
    const withdrawn = await posts(owner);
    expect(withdrawn.get(direct.postId)).toEqual({ id: direct.postId, version: 1, createdAt: expect.any(String) });
    reads.mockClear();

    vi.stubEnv("MURPH_GAME_ENABLED", "false");
    expect((await ownerTime(friend.request("time"))).status).toBe(404);
    const disabled = await feed(friend.request("feed"));
    expect(disabled.status).toBe(404);
    expect(await disabled.json()).not.toHaveProperty("posts");
    expect(reads).not.toHaveBeenCalled();
  });

  it("posts and freezes the same personal milestone while a partner cannot read the private award", async () => {
    const owner = await person("Thistle"), peer = await person("Larch");
    await pair(peer, owner);
    const day = new Date().toISOString().slice(0, 10);
    await settleAwards(owner.id, [{ kind: "total", key: "synthetic-squat-crossing", measureId: "squats.reps",
      on: day, subjectMemberId: null, data: { unit: "reps", value: 600, noun: "squats" } }], async () => {});
    const awards = await readAwards(owner.id);
    const id = awards[0].id, key = "milestone:" + id;
    const source = gameWinInputs(owner.id, day, { facts: [], states: new Map(), awards }, null);
    vi.spyOn(inputs, "readHealthWinInputs").mockResolvedValue({ input: { member: { today: day, age: null, sex: null, wearableProvider: null } },
      milestones: source.milestones, sourceRevision: source.sourceRevision, distanceArtUrl: null, complete: true });
    const privateNotes = await (await notifications(owner.request("notifications"))).json();
    expect(privateNotes.highlights).toMatchObject([{ id: key, actors: [], unread: true,
      open: { kind: "milestone", key: id }, action: { kind: "post", milestoneKey: id } }]);
    expect((await (await notifications(peer.request("notifications"))).json()).highlights).toEqual([]);
    await db.gameProgressAward.update({ where: { memberId_lookup: { memberId: owner.id, lookup: id } }, data: { seenAt: new Date() } });
    expect((await (await notifications(owner.request("notifications"))).json()).highlights[0].unread).toBe(false);
    const picker = await (await wins(owner.request("wins"))).json();
    expect(picker.candidates).toMatchObject([{ id: key, kind: "milestone", filter: "milestones", chart: { type: "medal" } }]);
    const publish = await post(owner.request("posts", "POST", { id: randomUUID(), setRevision: picker.setRevision,
      cards: [{ candidateId: key, option: "original", specRevision: picker.candidates[0].specRevision }] }));
    expect(publish.status).toBe(200);
    expect((await (await notifications(owner.request("notifications"))).json()).highlights).toEqual([]);
    const offered = await (await pinCandidates(owner.request("me/pin-candidates"))).json();
    expect(offered.candidates).toContainEqual(expect.objectContaining({ key, revision: picker.setRevision, filter: "milestones" }));
    const result = await pin(owner.request("me/pins", "PUT", { picks: [{ key, revision: picker.setRevision }] }));
    expect(result.status).toBe(200);
    expect((await result.json()).pins).toMatchObject([{ key, pinnedOn: day, card: { kind: "milestone" } }]);
  });

  it("shows only dated working cheers, visible replies, open tickets, current joins and actionable invites", async () => {
    const owner = await person("Balsa"), peer = await person("Reedgrass");
    const gameId = await pair(owner, peer);
    await sealPrize(gameId, owner, [{ key: "synthetic-stake", item: "cook dinner" }]);
    const ticket = await db.gameTicket.create({ data: { id: randomUUID(), stakeKey: "synthetic-stake",
      gameId, owedBySeats: [1], owedToSeats: [0] } });
    const factor = profileFactorLookupKeys(owner.id, "steps").current;
    await db.healthWorkingOn.create({ data: { memberId: owner.id, factor, since: "2026-03-07", position: 0 } });
    const working = { ownerId: owner.id, memberId: peer.id, factor };
    await db.healthWorkingOnCheer.create({ data: { ...working, createdAt: null } });
    const postId = randomUUID(), parent = randomUUID(), child = randomUUID();
    await db.healthPost.create({ data: { id: postId, authorMemberId: peer.id } });
    await db.healthPostComment.create({ data: { id: parent, postId, authorMemberId: owner.id, bodyEncrypted: "synthetic-sealed" } });
    await db.healthPostComment.create({ data: { id: child, postId, parentCommentId: parent, authorMemberId: peer.id, bodyEncrypted: "synthetic-sealed" } });
    const inviteId = randomUUID(), token = randomUUID();
    games.push(inviteId);
    const sealed = await gameCrypto.sealGameText({ table: "game", field: "invite_token", memberId: peer.id, rowId: inviteId }, token);
    await db.game.create({ data: { id: inviteId, createdBy: peer.id, wordsOwnerMemberId: peer.id,
      status: "invited", terms: {}, termsWordsEncrypted: "unused", inviteTokenEncrypted: sealed,
      invitees: { create: { seat: 1, memberId: owner.id } } } });
    const list = async () => {
      const result = await notifications(owner.request("notifications"));
      expect(result.status).toBe(200);
      return result.json();
    };
    expect(await list()).toMatchObject({ unread: 4, items: expect.arrayContaining([
      expect.objectContaining({ kind: "ticket", open: { kind: "tickets" } }),
      expect.objectContaining({ kind: "reply", open: { kind: "post", postId } }),
      expect.objectContaining({ kind: "joined", open: { kind: "game", gameId } }),
      expect.objectContaining({ kind: "challenge", open: { kind: "invite", token } }),
    ]) });
    await db.healthWorkingOnCheer.update({ where: { memberId_ownerId_factor: working }, data: { createdAt: new Date() } });
    expect(await list()).toMatchObject({ unread: 5, items: expect.arrayContaining([
      expect.objectContaining({ kind: "workingOnCheer", open: { kind: "workingOn", factor: "steps" } }),
    ]) });
    await db.gameTicket.update({ where: { id: ticket.id }, data: { status: "redeemed" } });
    await db.game.update({ where: { id: inviteId }, data: { inviteExpiresAt: new Date(0) } });
    expect(await list()).toMatchObject({ unread: 3 });
  });

  it("names each open ticket's prize in its row and keeps the plain words without one", async () => {
    const owner = await person("Nora"), peer = await person("Theo");
    const gameId = await pair(owner, peer);
    await sealPrize(gameId, owner, [{ key: "dinner", item: "cook dinner" }]);
    const ticket = (stakeKey: string, owedBySeats: number[], owedToSeats: number[]) =>
      db.gameTicket.create({ data: { id: randomUUID(), stakeKey, gameId, owedBySeats, owedToSeats } });
    const [owed, earned, unnamed] = [await ticket("dinner", [1], [0]), await ticket("dinner", [0], [1]), await ticket("retired", [1], [0])];
    // Another game's words don't parse: its ticket keeps the plain words and the list still loads.
    const unreadable = await db.gameTicket.create({ data: { id: randomUUID(), stakeKey: "dinner",
      gameId: await pair(owner, peer), owedBySeats: [1], owedToSeats: [0] } });
    const result = await notifications(owner.request("notifications"));
    expect(result.status).toBe(200);
    const rows: { id: string; lead: string; text: string }[] = (await result.json()).items;
    const row = (id: string) => rows.find(item => item.id === `ticket:${id}`);
    expect(row(owed.id)).toMatchObject({ lead: "Theo", text: 'owes you "Cook dinner".' });
    expect(row(earned.id)).toMatchObject({ lead: "Theo", text: 'earned "Cook dinner" from you.' });
    expect(row(unnamed.id)).toMatchObject({ lead: "Theo", text: "owes you a ticket." });
    expect(row(unreadable.id)).toMatchObject({ lead: "Theo", text: "owes you a ticket." });
  });

  it("counts visible notifications, groups by local date and advances a single read mark", async () => {
    const owner = await person("Ochre"), peer = await person("Quartz"), other = await person("Slate");
    for (const handler of [notifications, unread, seen]) {
      const unauthenticated = await handler(new Request("https://example.invalid/notifications"));
      expect(unauthenticated.status).toBe(401);
    }
    const list = async () => {
      const response = await notifications(owner.request("notifications"));
      expect(response.status).toBe(200);
      return response.json();
    };
    const badge = async () => (await unread(owner.request("notifications/unread"))).json();
    const mark = async (through: string) => (await seen(owner.request("notifications/seen", "POST", { through }))).json();
    expect(await list()).toEqual({ unread: 0, highlights: [], items: [] });
    await pair(peer, owner);
    await pair(other, owner);
    const postId = randomUUID();
    await db.healthPost.create({ data: { id: postId, authorMemberId: owner.id } });
    const now = Date.now();
    const recent = new Date(now - 3600000);
    await db.healthPostCheer.createMany({ data: [peer, other].map((actor, i) => ({ memberId: actor.id, postId,
      createdAt: new Date(recent.getTime() - i) })) });
    const cheer = { kind: "cheer", actorCount: 2, actors: [{ memberId: peer.id }, { memberId: other.id }] };
    const first = await list();
    expect(first).toMatchObject({ unread: 1, items: [cheer] });
    expect((await list()).items[0].id).toBe(first.items[0].id);
    await db.healthPostComment.createMany({ data: Array.from({ length: 198 }, (_, i) => ({
      id: randomUUID(), postId, authorMemberId: peer.id, createdAt: new Date(now - 20000 - i), bodyEncrypted: "synthetic-unopened",
    })) });
    const timings: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const start = performance.now();
      const loaded = await list();
      timings.push(Math.round(performance.now() - start));
      expect(loaded.unread).toBe(99);
      expect(loaded.items).toHaveLength(80);
    }
    process.stdout.write(`Synthetic 200-event notifications GET (ms): ${timings.join(", ")}\n`);
    expect(await badge()).toEqual({ unread: 99 });
    const through = new Date(now).toISOString();
    expect(await mark(through)).toEqual({ unread: 0 });
    expect(await mark(new Date(now - 86400000).toISOString())).toEqual({ unread: 0 });
    const stream = await prepareHealthProfileExport(owner.id, async () => {});
    const chunks = [];
    for await (const chunk of stream!()) chunks.push(JSON.parse(chunk));
    expect(chunks[0].healthProfile.notificationsSeenThrough).toBe(through);
    await db.healthFeedHide.create({ data: { memberId: peer.id, hiddenMemberId: owner.id } });
    expect(await list()).toMatchObject({ items: [{ kind: "cheer", actorCount: 1, actors: [{ memberId: other.id }] }] });
    await db.gameBlock.create({ data: { blockerMemberId: owner.id, blockedMemberId: other.id } });
    expect(await list()).toEqual({ unread: 0, items: [], highlights: [] });
    await db.healthFeedHide.deleteMany({ where: { memberId: peer.id } });
    await revokeHostedConsentScope({ memberId: peer.id, scope: "launch.health-data", prisma: db });
    expect(await list()).toEqual({ unread: 0, items: [], highlights: [] });
  });

  it("serves the logged intervention and run counts from the stored win set", async () => {
    const member = await person();
    const client = createBrowserVaultQueryClient(await experimentReplica());
    const load = vi.spyOn(companion, "loadPublishedCompanionMetricReplica").mockResolvedValue({ client, state: "ready", freshness: "fresh" });
    for (let read = 0; read < 2; read++) {
      const response = await wins(member.request("wins"));
      expect(response.status).toBe(200);
      const { candidates } = await response.json();
      expect(candidates).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "experiment_result", title: { number: "Meditation", measure: "" },
          chart: expect.objectContaining({ adherence: { done: 13, target: 10 } }) }),
        expect.objectContaining({ kind: "experiment_result", title: { number: "Running", measure: "" },
          chart: expect.objectContaining({ adherence: { done: 11, target: 15 } }) }),
      ]));
    }
    expect(load).toHaveBeenCalledOnce();
  });

  it("publishes only the experiment readings shown by each composer using the same rebuilt set", async () => {
    const author = await person(), partner = await person();
    await pair(author, partner);
    const client = createBrowserVaultQueryClient(await nightlySleepReplica());
    vi.spyOn(companion, "loadPublishedCompanionMetricReplica").mockResolvedValue({ client, state: "ready", freshness: "fresh" });
    const preview = await wins(author.request("wins?refresh=1"));
    expect(preview.status).toBe(200);
    const set: { setRevision: string; candidates: CardSpec[] } = await preview.json();
    const card = set.candidates.find(candidate => candidate.kind === "experiment_result")!;
    expect(card.chart.series).toMatchObject([
      { mean: 375.94, values: [...Array.from({ length: 29 }, (_, i) => 362 + i), 405] },
      { mean: 450, values: [420, 450, 480] },
    ]);
    const meansOnly = { ...card.chart, series: card.chart.series.map(({ label, start, end, mean }) => ({ label, start, end, mean })) };
    for (const [selection, expected] of [
      [{ option: "original" }, meansOnly],
      [{ option: "original", showsExperimentNightlyValues: true }, card.chart],
      [{ option: "hide_numbers" }, { type: "hidden" }],
      [{ option: "hide_numbers", showsExperimentNightlyValues: true }, { type: "hidden" }],
    ] as const) {
      const id = randomUUID();
      const receipt = await post(author.request("posts", "POST", {
        id, setRevision: set.setRevision, cards: [{ candidateId: card.id, ...selection }],
      }));
      expect(receipt.status).toBe(200);
      const { cardsEncrypted } = await db.healthPost.findUniqueOrThrow({ where: { id }, select: { cardsEncrypted: true } });
      const [stored] = await crypto.openHealthTexts([{
        memberId: author.id, table: "health_post", rowId: id, field: "card:0", value: cardsEncrypted[0],
      }]);
      expect(JSON.parse(stored).spec.chart).toEqual(expected);
      const page = await feed(partner.request("feed"));
      expect(page.status).toBe(200);
      const { posts } = await page.json();
      expect(posts.find((item: { id: string }) => item.id === id)?.cards[0].spec.chart).toEqual(expected);
    }
  });

  it.each([false, true])("reads one viewer measure privately without changing suggestions or interactions (legacy: %s)", async legacy => {
    const author = await person(), viewer = await person();
    await pair(author, viewer);
    const shared = await frozenLabPost(author, "original", legacy);
    const expected = { ...shared.card, spec: { ...shared.card.spec, measure: "insulin" } };
    const page = await feed(viewer.request("feed"));
    expect(page.status).toBe(200);
    expect(await page.json()).toMatchObject({ posts: [{ id: shared.postId, cards: [expected] }] });
    expect(await (await readPost(viewer, shared.postId)).json()).toMatchObject({ post: { cards: [expected] } });
    const input = insulinReading(8.1, new Date().toISOString().slice(0, 10));
    vi.spyOn(inputs, "readHealthWinInputs").mockResolvedValue({
      input: { ...input, sessions: Array.from({ length: 3 }, () => ({ date: input.member.today, type: "walk", minutes: 23 })) },
      milestones: [], sourceRevision: "fixture", complete: true, distanceArtUrl: null,
    });
    const suggestions = await wins(viewer.request("wins"));
    expect(suggestions.status).toBe(200);
    const before = await suggestions.json();
    expect(before.candidates).toHaveLength(1);
    const offered = (await (await notifications(viewer.request("notifications"))).json()).highlights;
    expect(offered).toMatchObject([{ kind: "winReady", action: { kind: "post", winId: before.candidates[0].id } }]);
    const stored = () => db.healthWinSet.findMany({ where: { memberId: viewer.id } });
    const sealed = await stored();
    const presentation = () => db.healthWinNudge.findUniqueOrThrow({ where: { memberId: viewer.id } });
    const lastPresented = await presentation();
    const source = vi.spyOn(inputs, "readMeasureInputs").mockResolvedValue({ input, observed: true });
    const response = await shared.read(viewer);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const result = await response.json();
    const measure = { key: "insulin", source: "labs", label: "insulin" };
    expect(result).toMatchObject({
      measure, reason: null, friend: { value: 3.4, unit: "µIU/mL" },
      card: { candidateId: "mine:insulin:percentile", measure: "insulin", specRevision: expect.stringMatching(/^[0-9a-f]{64}$/u),
        chart: { type: "percentile", value: 8.1 }, change_options: [{ id: "original" }, { id: "hide_numbers" }] },
    });
    expect(Object.keys(result.friend).sort()).toEqual(["unit", "value"]);
    source.mockResolvedValue({ input: { member: input.member }, observed: false });
    expect(await (await shared.read(viewer)).json()).toEqual({ measure, card: null, reason: "no_labs", friend: null });
    expect(await presentation()).toEqual(lastPresented);
    expect(await (await wins(viewer.request("wins"))).json()).toEqual(before);
    expect(await stored()).toEqual(sealed);
    const post = await db.healthPost.findUniqueOrThrow({ where: { id: shared.postId },
      select: { cheerPushClaimedAt: true, _count: { select: { cheers: true, comments: true } } } });
    expect(post).toEqual({ cheerPushClaimedAt: null, _count: { cheers: 0, comments: 0 } });
    expect(deferred).toHaveLength(0);
    expect((await db.healthPost.findUniqueOrThrow({ where: { id: shared.postId } })).cardsEncrypted).toEqual(shared.cardsEncrypted);
  });

  it("says when the viewer's own card for the measure is already in one of their posts", async () => {
    const author = await person(), viewer = await person();
    await pair(author, viewer);
    const shared = await frozenLabPost(author);
    const input = insulinReading(8.1, new Date().toISOString().slice(0, 10));
    vi.spyOn(inputs, "readMeasureInputs").mockResolvedValue({ input, observed: true });
    const first = await (await shared.read(viewer)).json();
    expect(first).toMatchObject({ card: { candidateId: "mine:insulin:percentile" }, shared: false });
    const original = first.card.change_options.find((option: { id: string }) => option.id === "original");
    const posted = await post(viewer.request("posts", "POST", { id: randomUUID(),
      cards: [{ candidateId: first.card.candidateId, option: "original", specRevision: original.specRevision }] }));
    expect(posted.status).toBe(200);
    expect(await (await shared.read(viewer)).json()).toMatchObject({ card: { id: first.card.id }, shared: true });
  });

  it("shows a viewer's draw from over a year ago as old and won't post it", async () => {
    const author = await person(), viewer = await person();
    await pair(author, viewer);
    const shared = await frozenLabPost(author);
    const today = new Date().toISOString().slice(0, 10);
    const input = insulinReading(8.1, today);
    input.labs = [{ ...input.labs![0], date: new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10) }];
    vi.spyOn(inputs, "readMeasureInputs").mockResolvedValue({ input, observed: true });
    const opened = await (await shared.read(viewer)).json();
    expect(opened).toMatchObject({ card: { candidateId: "mine:insulin:percentile" }, old: true, shared: false });
    const original = opened.card.change_options.find((option: { id: string }) => option.id === "original");
    const refused = await post(viewer.request("posts", "POST", { id: randomUUID(),
      cards: [{ candidateId: opened.card.candidateId, option: "original", specRevision: original.specRevision }] }));
    expect(refused.status).toBe(400);
    expect(await db.healthPost.count({ where: { authorMemberId: viewer.id } })).toBe(0);
  });

  it("opens only a visible partner's selected measure and rejects stale post versions after the replica read", async () => {
    const author = await person(), viewer = await person();
    await pair(author, viewer);
    const shared = await frozenLabPost(author);
    const hidden = await frozenLabPost(author, "hide_numbers");
    const source = vi.spyOn(inputs, "readMeasureInputs");
    expect((await shared.read(author)).status).toBe(400);
    expect((await hidden.read(viewer)).status).toBe(400);
    expect((await shared.read(viewer, "another-card")).status).toBe(404);
    await db.gameBlock.create({ data: { blockerMemberId: author.id, blockedMemberId: viewer.id } });
    expect((await shared.read(viewer)).status).toBe(404);
    await db.gameBlock.deleteMany({ where: { blockerMemberId: author.id } });
    await db.healthFeedHide.create({ data: { memberId: viewer.id, hiddenMemberId: author.id } });
    expect((await shared.read(viewer)).status).toBe(404);
    await db.healthFeedHide.deleteMany({ where: { memberId: viewer.id } });
    expect(source).not.toHaveBeenCalled();
    source.mockImplementationOnce(async (_auth, today) => {
      await db.healthPost.update({ where: { id: shared.postId }, data: { version: { increment: 1 } } });
      return { input: insulinReading(7.2, today), observed: true };
    });
    expect((await shared.read(viewer)).status).toBe(404);
    source.mockImplementationOnce(async (_auth, today) => {
      await revokeHostedConsentScope({ memberId: author.id, scope: "launch.health-data", prisma: db });
      return { input: insulinReading(7.2, today), observed: true };
    });
    expect((await shared.read(viewer)).status).toBe(404);
    expect((await shared.read(viewer)).status).toBe(404);
    await recordHostedLaunchRequiredConsent({ memberId: author.id, scope: "launch.health-data", prisma: db });
    source.mockImplementationOnce(async (_auth, today) => {
      await revokeHostedConsentScope({ memberId: viewer.id, scope: "launch.health-data", prisma: db });
      return { input: insulinReading(7.2, today), observed: true };
    });
    expect((await shared.read(viewer)).status).toBe(404);
    await recordHostedLaunchRequiredConsent({ memberId: viewer.id, scope: "launch.health-data", prisma: db });
    await db.healthPost.update({ where: { id: shared.postId }, data: { deletedAt: new Date() } });
    expect((await shared.read(viewer)).status).toBe(404);
    expect(source).toHaveBeenCalledTimes(3);
  });

  it("limits See yours across posts per viewer before opening content", async () => {
    const viewer = await person(), other = await person();
    const source = vi.spyOn(inputs, "readMeasureInputs");
    const missingPost = (who: Person) => {
      const id = randomUUID();
      return seeYours(who.request(`posts/${id}/see-yours?card=some-card`), context(id));
    };
    for (let n = 0; n < 10; n++) expect((await missingPost(viewer)).status).toBe(404);
    const limited = await missingPost(viewer);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("cache-control")).toBe("private, no-store");
    expect((await missingPost(other)).status).toBe(404);
    expect(source).not.toHaveBeenCalled();
  });

  it("limits a payoff and its interactions to the two players across feed, profile, detail and photo reads", async () => {
    const poster = await person(), player = await person(), otherPartner = await person();
    const gameId = await pair(poster, player);
    await pair(poster, otherPartner);
    const id = randomUUID(), photoId = randomUUID(), commentId = randomUUID();
    const [storageKeyEncrypted] = await crypto.sealHealthTexts([{
      table: "health_post_attachment", memberId: poster.id, rowId: photoId, field: "storage_key", value: "synthetic-photo",
    }]);
    await db.healthPost.create({ data: { id, gameId, authorMemberId: poster.id,
      attachments: { create: { id: photoId, memberId: poster.id, storageKeyEncrypted, status: "published" } },
    } });
    const bytes = Uint8Array.of(20, 30, 40);
    readPhotoObject.mockReset().mockResolvedValue({ envelope: "synthetic-photo-envelope" });
    vi.spyOn(crypto, "openHealthPhoto").mockImplementation(async () => bytes.slice());
    const readFeed = async (who: Person) => (await feed(who.request("feed"))).json();
    const readProfile = async (who: Person) => (await profile(who.request(`people/${poster.id}/profile`), memberContext(poster.id))).json();
    const readPhoto = (who: Person) => photo(who.request(`photos/${photoId}`), context(photoId));
    const addCheer = (who: Person) => cheer(who.request(`posts/${id}/cheer`, "PUT"), context(id));
    const addComment = (who: Person) => comment(who.request(`posts/${id}/comments`, "POST", {
      id: commentId, body: "The blue ribbon arrived.",
    }), context(id));

    const openCards = vi.spyOn(crypto, "openHealthTexts");
    expect((await seeYours(otherPartner.request(`posts/${id}/see-yours?card=game:${gameId}`), context(id))).status).toBe(404);
    expect(openCards).not.toHaveBeenCalled();

    expect((await readFeed(otherPartner)).posts).toEqual([]);
    expect(await readProfile(otherPartner)).toMatchObject({ memberId: poster.id, posts: [] });
    expect((await readPost(otherPartner, id)).status).toBe(404);
    expect((await comments(otherPartner.request(`posts/${id}/comments`), context(id))).status).toBe(404);
    expect((await readPhoto(otherPartner)).status).toBe(404);
    expect(readPhotoObject).not.toHaveBeenCalled();
    expect((await addCheer(otherPartner)).status).toBe(404);
    expect((await addComment(otherPartner)).status).toBe(404);

    expect((await readFeed(player)).posts).toMatchObject([{ id }]);
    expect((await readProfile(player)).posts).toMatchObject([{ id }]);
    expect((await readPost(player, id)).status).toBe(200);
    const response = await readPhoto(player);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    await db.healthPostAttachment.update({ where: { id: photoId }, data: { imageKey: "x/" + randomUUID() } });
    for (const viewer of [poster, player]) expect(await (await readPhoto(viewer)).json()).toEqual(delivery);
    expect((await readPhoto(otherPartner)).status).toBe(404);
    expect(imageControl.privateImageDelivery).toHaveBeenCalledTimes(2);
    expect((await addCheer(player)).status).toBe(204);
    expect((await addComment(player)).status).toBe(200);
    expect(await commentIds(player, id)).toEqual([commentId]);
    expect(await commentIds(poster, id)).toEqual([commentId]);
  });

  it("keeps the game audience on leave, block and game deletion, even with another shared game", async () => {
    const poster = await person(), player = await person(), id = randomUUID();
    const gameId = await pair(poster, player);
    await pair(poster, player);
    await db.healthPost.create({ data: { id, gameId, authorMemberId: poster.id } });
    const block = { blockerMemberId: player.id, blockedMemberId: poster.id };
    await db.gameBlock.create({ data: block });
    expect((await readPost(player, id)).status).toBe(404);
    await db.gameBlock.deleteMany({ where: block });
    expect((await readPost(player, id)).status).toBe(200);

    const seat = { gameId, memberId: player.id };
    const open = crypto.openHealthTexts;
    vi.spyOn(crypto, "openHealthTexts").mockImplementationOnce(async (...args) => {
      const result = await open(...args);
      await db.gamePlayer.updateMany({ where: seat, data: { leftAt: new Date() } });
      return result;
    });
    expect((await readPost(player, id)).status).toBe(404);
    expect((await (await feed(player.request("feed"))).json()).posts).toEqual([]);
    await db.gamePlayer.updateMany({ where: seat, data: { leftAt: null } });
    expect((await readPost(player, id)).status).toBe(200);
    await db.game.delete({ where: { id: gameId } });
    expect((await readPost(player, id)).status).toBe(404);
    expect((await readPost(poster, id)).status).toBe(200);
  });

  it("lists only the viewer's own hides newest first and removes an undone hide", async () => {
    const viewer = await person(), newest = await person(), oldest = await person(), other = await person();
    const stranger = await person();
    await pair(viewer, newest);
    await pair(viewer, oldest);
    await db.gameProfile.update({ where: { memberId: newest.id }, data: { photoKey: "fixture/portrait.jpg" } });
    await db.gameProfile.update({ where: { memberId: stranger.id }, data: { photoKey: "fixture/private.jpg" } });
    await db.healthFeedHide.createMany({ data: [
      { memberId: viewer.id, hiddenMemberId: oldest.id, createdAt: new Date("2026-03-05") },
      { memberId: other.id, hiddenMemberId: viewer.id, createdAt: new Date("2026-03-07") },
      { memberId: viewer.id, hiddenMemberId: newest.id, createdAt: new Date("2026-03-06") },
      { memberId: viewer.id, hiddenMemberId: stranger.id, createdAt: new Date("2026-03-04") },
    ] });
    const read = () => listHides(viewer.request("hides?memberId=" + other.id));
    const response = await read();
    expect(response.status).toBe(200);
    const oldestIdentity = { memberId: oldest.id, firstName: "Finch", avatarUrl: null };
    const unnamed = { memberId: stranger.id, firstName: null, avatarUrl: null };
    expect(await response.json()).toEqual({ people: [
      { memberId: newest.id, firstName: "Finch", avatarUrl: "/api/game/v1/media/fixture%2Fportrait.jpg" },
      oldestIdentity, unnamed,
    ] });
    const open = gameCrypto.openGameTexts;
    vi.spyOn(gameCrypto, "openGameTexts").mockImplementationOnce(async (...args) => {
      const result = await open(...args);
      expect((await unhide(viewer.request("hides/" + newest.id, "DELETE"), memberContext(newest.id))).ok).toBe(true);
      await db.healthFeedHide.create({ data: { memberId: oldest.id, hiddenMemberId: viewer.id } });
      return result;
    });
    expect(await (await read()).json()).toEqual({ people: [
      { memberId: oldest.id, firstName: null, avatarUrl: null }, unnamed,
    ] });
    vi.stubEnv("MURPH_GAME_ENABLED", "false");
    expect((await read()).status).toBe(404);
  });

  it("admits hides for visible commenters without exposing inaccessible people through Settings", async () => {
    const viewer = await person(), poster = await person(), commenter = await person(), stranger = await person();
    await pair(viewer, poster);
    await pair(poster, commenter);
    const postId = await share(poster);
    const addComment = async (visibility: "poster" | "everyone") => {
      const id = randomUUID();
      expect((await comment(commenter.request(`posts/${postId}/comments`, "POST", {
        id, visibility, body: "Made time for the trail.",
      }), context(postId))).status).toBe(200);
      return id;
    };
    const set = async (id: string) => {
      const response = await hide(viewer.request("hides/" + id, "PUT"), memberContext(id));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ hidden: true });
    };
    const read = async () => (await listHides(viewer.request("hides"))).json();
    await addComment("poster");
    for (const id of [stranger.id, randomUUID(), commenter.id]) await set(id);
    expect(await read()).toEqual({ people: [] });
    const publicId = await addComment("everyone");
    await set(commenter.id);
    await set(commenter.id);
    expect(await read()).toEqual({ people: [{ memberId: commenter.id, firstName: "Finch", avatarUrl: null }] });
    expect((await deleteComment(commenter.request("comments/" + publicId, "DELETE"), context(publicId))).status).toBe(204);
    expect(await read()).toEqual({ people: [{ memberId: commenter.id, firstName: null, avatarUrl: null }] });
    expect((await unhide(viewer.request("hides/" + commenter.id, "DELETE"), memberContext(commenter.id))).status).toBe(200);
    expect(await read()).toEqual({ people: [] });
  });

  it("identifies refused activity names on writes and preserves a committed post's receipt", async () => {
    const author = await person();
    const id = randomUUID(), path = `activities/${id}`;
    const summary = { id, kind: "other", startedAt: "2037-10-02T11:20:00Z", movingSec: 214, elapsedSec: 230 };
    const save = (activity: object) => saveActivity(author.request(path, "PUT", { activity }), context(id));

    const refused = await save({ ...summary, name: "Ghost pepper relay" });
    expect(refused.status).toBe(400);
    expect(refused.headers.get("cache-control")).toBe("private, no-store");
    expect(await refused.json()).toMatchObject({ error: { code: "HEALTH_ACTIVITY_NAME_INVALID" } });
    const malformed = await save({ ...summary, name: "Hoop relay", elapsedSec: -1 });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    expect(await db.healthActivity.count({ where: { id } })).toBe(0);
    expect(await (await save(summary)).json()).toEqual({ id });

    const activity = { ...summary, id: randomUUID(), name: "Hoop relay" };
    const postId = randomUUID();
    const publish = (id: string) => post(author.request("posts", "POST", { id, activity, caption: "Relay practice" }));
    const receipt = { id: postId, version: 1 };
    expect(await (await publish(postId)).json()).toEqual(receipt);
    vi.spyOn(moderation, "isGameTextRefused").mockReturnValue(true);
    const denied = await publish(randomUUID());
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({ error: { code: "HEALTH_ACTIVITY_NAME_INVALID" } });
    const replay = await publish(postId);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(receipt);
  });

  it("advertises route recording to the author and shares the number-free map with a partner", async () => {
    const author = await person(), partner = await person();
    await pair(author, partner);
    vi.stubEnv("MURPH_HEALTH_PAINTED_RUNS", "false");
    const readFeed = async (viewer: Person) => (await feed(viewer.request("feed"))).json();
    expect((await readFeed(author)).record).toEqual({ timed: true, route: true, named: true });
    expect((await readFeed(partner)).record).toEqual({ timed: true, route: true, named: true });

    const paths = [encodePolyline([[-141.2, -32.4], [-141.199, -32.4]])];
    const activity = {
      id: randomUUID(), kind: "walk", startedAt: "2032-04-12T19:18:00Z", movingSec: 622, elapsedSec: 637,
      heartRate: { lowBpm: 92, avgBpm: 104, peakBpm: 121, perMinute: Array(11).fill(null) },
      route: { distanceM: 1000, climbM: 6, splits: [{ distanceM: 1000, seconds: 622 }], paths },
    };
    const preview = await previewActivity(author.request("activities/cards", "POST", { activity }));
    expect(preview.status).toBe(200);
    const { cards } = await preview.json();
    const map = cards.find((card: { kind: string }) => card.kind === "activity_route");
    expect(map.chart.stats?.map((stat: { label: string }) => stat.label)).not.toContain("Heart rate");
    const choice = map.change_options.find((option: { id: string }) => option.id === "hide_numbers");
    const id = randomUUID();
    const pick = { candidateId: map.candidateId, option: choice.id, specRevision: choice.specRevision };
    const publish = (specRevision = pick.specRevision) =>
      post(author.request("posts", "POST", { id, activity, cards: [{ ...pick, specRevision }] }));
    const stale = await publish("a".repeat(64));
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe("HEALTH_ACTIVITY_CARD_CHANGED");
    const receipt = await publish();
    expect(receipt.status).toBe(200);
    expect(await (await publish()).json()).toEqual(await receipt.json());
    const shared = await readPost(partner, id);
    expect(shared.status).toBe(200);
    // A painting may still be coming for a new post, so its map links one.
    expect((await shared.json()).post.cards).toEqual([{ id: map.candidateId, specRevision: choice.specRevision,
      spec: { ...choice.spec, chart: { ...choice.spec.chart, painting: `/api/game/v1/health/posts/${id}/painting` } } }]);
    expect(choice.spec.chart).toEqual({ type: "route_map", paths, frame: map.chart.frame });
    expect(deferred).toHaveLength(0);
  });

  it("stores Murph's ride and hike answers and posts a ride's route with its speed", async () => {
    const keys = ["ride", "hike"].map(kind => `name:v2:test:${kind}:${randomUUID()}`);
    try {
      await db.healthActivityKindDecision.createMany({
        data: keys.map((key, index) => ({ key, kind: index ? "hike" : "ride", route: true, timer: false })),
      });
      expect((await db.healthActivityKindDecision.findMany({ where: { key: { in: keys } }, select: { kind: true } }))
        .map(row => row.kind).sort()).toEqual(["hike", "ride"]);
    } finally {
      await db.healthActivityKindDecision.deleteMany({ where: { key: { in: keys } } });
    }

    const author = await person();
    vi.stubEnv("MURPH_HEALTH_PAINTED_RUNS", "false");
    const activity = {
      id: randomUUID(), kind: "ride", name: "Harbor loop", startedAt: "2034-05-20T07:10:00Z", movingSec: 480,
      elapsedSec: 500, route: { distanceM: 2000, climbM: 12, splits: [{ distanceM: 1000, seconds: 230 }, { distanceM: 1000, seconds: 250 }],
        paths: [encodePolyline([[-128.4, -36.2], [-128.39, -36.2]])] },
    };
    const preview = await previewActivity(author.request("activities/cards", "POST", { activity }));
    expect(preview.status).toBe(200);
    const { cards } = await preview.json();
    const map = cards.find((card: { kind: string }) => card.kind === "activity_route");
    expect(map.chart.stats.map((stat: { label: string }) => stat.label)).toEqual(["Distance", "Speed", "Time", "Climb"]);
    const choice = map.change_options.find((option: { id: string }) => option.id === "original");
    const id = randomUUID();
    const receipt = await post(author.request("posts", "POST", {
      id, activity, cards: [{ candidateId: map.candidateId, option: choice.id, specRevision: choice.specRevision }],
    }));
    expect(receipt.status).toBe(200);
    expect(await db.healthActivity.count({ where: { id: activity.id, postId: id } })).toBe(1);
  });

  async function postRun(author: Person, { paths = [encodePolyline([[-132, -41], [-131.999, -41]])], option = "hide_numbers" } = {}) {
    const activity = {
      id: randomUUID(), kind: "walk", startedAt: "2033-06-15T09:00:00Z", movingSec: 532, elapsedSec: 540,
      route: { distanceM: 1000, climbM: 0, splits: [{ distanceM: 1000, seconds: 532 }], paths },
    };
    const preview = await previewActivity(author.request("activities/cards", "POST", { activity }));
    const { cards } = await preview.json();
    const map = cards.find((card: { kind: string }) => card.kind === "activity_route");
    const choice = map.change_options.find((item: { id: string }) => item.id === option);
    const body = { id: randomUUID(), activity, caption: "An ocean fixture", cards: [
      { candidateId: map.candidateId, option: choice.id, specRevision: choice.specRevision },
    ] };
    expect((await post(author.request("posts", "POST", body))).status).toBe(200);
    return { id: body.id, mapId: map.candidateId as string, body };
  }

  /** Mapbox and the image service, answering with a small picture; `onMapbox` runs inside the satellite request. */
  function stubPainters({ onMapbox, edits = [] }: { onMapbox?: () => Promise<void>; edits?: Array<() => Response | undefined> } = {}) {
    vi.stubEnv("OPENAI_API_KEY", "fixture-image-service");
    vi.stubEnv("MAPBOX_ACCESS_TOKEN", "fixture-basemap");
    const providers: string[] = [];
    vi.stubGlobal("fetch", async (input: URL | RequestInfo) => {
      const url = new URL(input instanceof Request ? input.url : input);
      // The image SDK probes local FormData support before its first multipart request.
      if (url.href === "data:,") return new Response("");
      providers.push(url.hostname);
      const photo = await sharp({ create: { width: 48, height: 32, channels: 3, background: "#125c8c" } }).png().toBuffer();
      if (url.origin === "https://api.mapbox.com") {
        await onMapbox?.();
        return new Response(new Uint8Array(photo), { headers: { "Content-Type": "image/png" } });
      }
      if (url.href === "https://api.openai.com/v1/images/edits") {
        return edits.shift()?.() ?? Response.json({ data: [{ b64_json: photo.toString("base64") }] });
      }
      throw new Error("Unexpected provider in painting test.");
    });
    return providers;
  }

  const today = () => new Date(new Date().toISOString().slice(0, 10));
  const allowance = async () => (await db.gamePlaceArtBudget.findUnique({ where: { day: today() } }))?.attempts ?? 0;
  const paintingOf = (who: Person, id: string) => readPainting(who.request(`posts/${id}/painting`), context(id));
  const stored = (postId: string) => db.healthPostAttachment.findFirst({ where: { postId, kind: "painting", status: "published" } });
  const attachImage = (memberId: string, postId: string, kind: "photo" | "painting") =>
    db.healthPostAttachment.create({ data: { id: randomUUID(), memberId, postId, kind, status: "published", imageKey: `x/${randomUUID()}` } });

  // Byte seals have no string test codec. This stand-in keeps the post binding visible.
  const fakeSeal = async ({ memberId, postId, value }: { memberId: string; postId: string; value: Uint8Array }) =>
    `${memberId}:${postId}:${Buffer.from(value).toString("base64")}`;
  function enablePainting() {
    vi.stubEnv("MURPH_HEALTH_PAINTED_RUNS", "true");
    vi.spyOn(crypto, "openHealthPainting").mockImplementation(async ({ memberId, postId, value }) => {
      const [owner, post, bytes] = value.split(":");
      if (owner !== memberId || post !== postId) throw new Error("Wrong painting binding.");
      return new Uint8Array(Buffer.from(bytes!, "base64"));
    });
  }

  it.each(["removed map", "deleted post", "withdrawn before painting", "withdrawn during the satellite request", "admission read failed", "retained map"] as const)(
    "rechecks post and consent after the route post commits: %s", async change => {
      const author = await person(), partner = await person(), stranger = await person();
      await pair(author, partner);
      enablePainting();
      const providers = stubPainters({ onMapbox: change === "withdrawn during the satellite request"
        ? () => revokeHostedConsentScope({ memberId: author.id, scope: "launch.health-data", prisma: db }).then(() => undefined) : undefined });
      const run = await postRun(author);
      // A replayed post schedules nothing more.
      expect((await post(author.request("posts", "POST", run.body))).status).toBe(200);
      expect(deferred).toHaveLength(1);
      expect(providers).toEqual([]);
      expect((await paintingOf(author, run.id)).status).toBe(404);

      const path = `posts/${run.id}`;
      if (change === "deleted post") {
        expect((await deletePost(author.request(path, "DELETE"), context(run.id))).status).toBe(204);
      } else if (change === "withdrawn before painting") {
        await revokeHostedConsentScope({ memberId: author.id, scope: "launch.health-data", prisma: db });
      } else if (change === "removed map" || change === "retained map") {
        const update = change === "removed map" ? { removeCardIds: [run.mapId] } : { caption: "Revised fixture" };
        expect((await editPost(author.request(path, "PATCH", { expectedVersion: 1, ...update }), context(run.id))).status).toBe(200);
      }
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      if (change === "admission read failed") {
        vi.spyOn(audience, "findVisibleHealthPost").mockRejectedValueOnce(new TypeError("Synthetic private payload"));
      }
      const before = await allowance();
      for (const task of deferred) await task();
      if (change === "admission read failed") {
        expect(log).toHaveBeenCalledExactlyOnceWith("Health wins run painting failed.", { errorClass: "TypeError" });
      } else {
        expect(log).not.toHaveBeenCalled();
      }
      if (change === "retained map") {
        expect(providers).toEqual(["api.mapbox.com", "api.openai.com"]);
        expect(await allowance()).toBe(before + 1);
        for (const viewer of [author, partner]) {
          const response = await paintingOf(viewer, run.id);
          expect(response.status).toBe(200);
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          expect(response.headers.get("referrer-policy")).toBe("no-referrer");
          expect(await response.json()).toEqual(delivery);
        }
        expect((await paintingOf(stranger, run.id)).status).toBe(404);
        expect(imageControl.privateImageDelivery).toHaveBeenCalledTimes(2);
        const card = (await (await readPost(partner, run.id)).json()).post.cards[0];
        expect(card.spec.chart.painting).toBe(`/api/game/v1/health/posts/${run.id}/painting?v=${(await stored(run.id))!.id}`);
      } else {
        expect(providers).toEqual(change === "withdrawn during the satellite request" ? ["api.mapbox.com"] : []);
        expect(await allowance()).toBe(before);
        expect(await stored(run.id)).toBeNull();
        expect((await paintingOf(author, run.id)).status).toBe(404);
      }
    },
  );

  it("inlines requested photo and painting deliveries on the feed, profile and detail reads", async () => {
    const owner = await person(), peer = await person(), stranger = await person();
    await pair(owner, peer);
    enablePainting();
    const run = await postRun(owner);
    const path = `posts/${run.id}`;
    const detail = (who: Person, query: string) => readPost(who, run.id, query);
    const signed = "?delivery=signed";
    const paintingPath = `/api/game/v1/health/${path}/painting`;
    const pending = (await (await detail(peer, signed)).json()).post.cards[0].spec.chart;
    expect(pending.painting).toBe(paintingPath);
    expect(pending).not.toHaveProperty("paintingDelivery");

    const photo = await attachImage(owner.id, run.id, "photo");
    const painting = await attachImage(owner.id, run.id, "painting");
    const painted = { ...delivery, url: "https://imagedelivery.net/example/map?exp=2&sig=fixture" };
    imageControl.privateImageDelivery.mockImplementation(async ({ mediaId }) => mediaId === painting.imageKey ? painted : delivery);
    for (const query of ["", signed]) {
      const reads = [await feed(peer.request("feed" + query)), await detail(peer, query),
        await profile(peer.request(`people/${owner.id}/profile${query}`), memberContext(owner.id))];
      for (const response of reads) {
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        const body = await response.json();
        const post = body.post ?? body.posts[0];
        expect(post.attachmentId).toBe(photo.id);
        expect(post.cards[0].spec.chart.painting).toBe(`${paintingPath}?v=${painting.id}`);
        if (query) {
          expect(post.photoDelivery).toEqual(delivery);
          expect(post.cards[0].spec.chart.paintingDelivery).toEqual(painted);
        } else {
          expect(post).not.toHaveProperty("photoDelivery");
          expect(post.cards[0].spec.chart).not.toHaveProperty("paintingDelivery");
        }
      }
      expect(imageControl.privateImageDelivery).toHaveBeenCalledTimes(query ? 6 : 0);
    }
    for (const attachment of [photo, painting]) {
      expect(imageControl.privateImageDelivery).toHaveBeenCalledWith({ userId: owner.id, mediaId: attachment.imageKey, variant: "photo" });
    }
    const fallback = await readPainting(peer.request(`${path}/painting?v=${painting.id}&delivery=signed`), context(run.id));
    expect(await fallback.json()).toEqual(painted);

    imageControl.privateImageDelivery.mockImplementation(async ({ mediaId }) => {
      if (mediaId === photo.imageKey) throw new Error("Temporary signing failure");
      return painted;
    });
    const partial = (await (await detail(peer, signed)).json()).post;
    expect(partial).not.toHaveProperty("photoDelivery");
    expect(partial.attachmentId).toBe(photo.id);
    expect(partial.cards[0].spec.chart.paintingDelivery).toEqual(painted);

    await db.healthFeedHide.create({ data: { memberId: peer.id, hiddenMemberId: owner.id } });
    imageControl.privateImageDelivery.mockClear();
    for (const excluded of [stranger, peer]) {
      expect((await (await feed(excluded.request("feed" + signed))).json()).posts).toEqual([]);
      expect((await detail(excluded, signed)).status).toBe(404);
      expect((await profile(excluded.request(`people/${owner.id}/profile${signed}`), memberContext(owner.id))).status).toBe(404);
    }
    expect(imageControl.privateImageDelivery).not.toHaveBeenCalled();
  });

  it("rechecks painting identity and viewer consent after signing independently of the post version", async () => {
    const owner = await person(), peer = await person();
    await pair(owner, peer);
    enablePainting();
    const run = await postRun(owner);
    const photo = await attachImage(owner.id, run.id, "photo");
    const original = await attachImage(owner.id, run.id, "painting");
    const read = async () => (await (await readPost(peer, run.id, "?delivery=signed")).json()).post;
    imageControl.privateImageDelivery.mockImplementationOnce(async () => {
      await db.healthPostAttachment.update({ where: { id: original.id }, data: { status: "retired" } });
      await attachImage(owner.id, run.id, "painting");
      return delivery;
    });
    const repainted = await read();
    expect(repainted.photoDelivery).toEqual(delivery);
    const chart = repainted.cards[0].spec.chart;
    expect(chart).not.toHaveProperty("paintingDelivery");
    const replacement = (await stored(run.id))!;
    expect(chart.painting).toBe(`/api/game/v1/health/posts/${run.id}/painting?v=${replacement.id}`);
    const oldLink = peer.request(`posts/${run.id}/painting?v=${original.id}`);
    expect(await (await readPainting(oldLink, context(run.id))).json()).toEqual(delivery);
    expect(imageControl.privateImageDelivery).toHaveBeenLastCalledWith({ userId: owner.id, mediaId: replacement.imageKey, variant: "photo" });
    expect((await read()).cards[0].spec.chart.paintingDelivery).toEqual(delivery);

    imageControl.privateImageDelivery.mockImplementationOnce(async () => {
      await revokeHostedConsentScope({ memberId: peer.id, scope: "launch.health-data", prisma: db });
      return delivery;
    });
    const withdrawn = await read();
    expect(withdrawn.photoDelivery).toEqual(delivery);
    expect(withdrawn.cards[0].spec.chart).not.toHaveProperty("paintingDelivery");
    expect((await paintingOf(peer, run.id)).status).toBe(403);
    imageControl.privateImageDelivery.mockClear();
    expect((await read()).cards[0].spec.chart).not.toHaveProperty("paintingDelivery");
    expect(imageControl.privateImageDelivery).toHaveBeenCalledTimes(1);
    imageControl.privateImageDelivery.mockImplementationOnce(async () => {
      await db.healthPostAttachment.update({ where: { id: photo.id }, data: { status: "retired" } });
      return delivery;
    });
    const retired = await read();
    expect(retired.attachmentId).toBeNull();
    expect(retired).not.toHaveProperty("photoDelivery");
  });

  it("signs only the first screen of the page, in one round", async () => {
    const author = await person();
    const posts = Array.from({ length: 21 }, () => ({ id: randomUUID(), authorMemberId: author.id }));
    await db.healthPost.createMany({ data: posts });
    await db.healthPostAttachment.createMany({ data: posts.map(({ id }) => ({
      id: randomUUID(), memberId: author.id, postId: id, status: "published", imageKey: `x/${randomUUID()}`,
    })) });
    let active = 0, peak = 0;
    imageControl.privateImageDelivery.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      return delivery;
    });
    const page = await (await feed(author.request("feed?delivery=signed"))).json();
    expect(page.posts).toHaveLength(20);
    expect(page.nextCursor).toBeTruthy();
    expect(imageControl.privateImageDelivery).toHaveBeenCalledTimes(6);
    expect(peak).toBe(6);
    expect(page.posts.map((post: { photoDelivery?: unknown }) => Boolean(post.photoDelivery)))
      .toEqual([...Array(6).fill(true), ...Array(14).fill(false)]);
  });

  it("leaves out a link that is not signed in time, and still answers the page", async () => {
    const author = await person();
    const posts = [{ id: randomUUID(), authorMemberId: author.id }];
    await db.healthPost.createMany({ data: posts });
    await db.healthPostAttachment.createMany({ data: posts.map(({ id }) => ({
      id: randomUUID(), memberId: author.id, postId: id, status: "published", imageKey: `x/${randomUUID()}`,
    })) });
    imageControl.privateImageDelivery.mockImplementation(() => new Promise(() => {}));
    const started = performance.now();
    const response = await feed(author.request("feed?delivery=signed"));
    expect(response.status).toBe(200);
    expect(performance.now() - started).toBeLessThan(5_000);
    const [post] = (await response.json()).posts;
    expect(post.attachmentId).toBeTruthy();
    expect(post.photoDelivery).toBeUndefined();
  });

  it("clears a painting with its route card or its post, and never stores one after either", async () => {
    const author = await person(), partner = await person();
    await pair(author, partner);
    enablePainting();
    stubPainters();
    const paint = async (between?: (id: string, mapId: string) => Promise<unknown>) => {
      deferred.length = 0;
      const run = await postRun(author);
      imageControl.putPrivateImage.mockImplementationOnce(async () => {
        await between?.(run.id, run.mapId);
      });
      for (const task of deferred) await task();
      return run;
    };
    const edit = (id: string, expectedVersion: number, update: object) =>
      editPost(author.request(`posts/${id}`, "PATCH", { expectedVersion, ...update }), context(id));

    // A caption edit while the painting is sealed moves the version on; the painting still lands.
    const captioned = await paint((id) => edit(id, 1, { caption: "Edited while painting" }));
    expect(await stored(captioned.id)).not.toBeNull();
    expect((await paintingOf(partner, captioned.id)).status).toBe(200);
    const photoId = randomUUID();
    const photoKey = "x/" + randomUUID();
    await db.healthPostAttachment.create({ data: {
      id: photoId, memberId: author.id, postId: captioned.id, kind: "photo", status: "published", imageKey: photoKey,
    } });
    const page = await (await readPost(partner, captioned.id)).json();
    expect(page.post.attachmentId).toBe(photoId);
    // Removing the map afterwards clears only the painting, in the same transaction.
    expect((await edit(captioned.id, 2, { removeCardIds: [captioned.mapId] })).status).toBe(200);
    expect(await stored(captioned.id)).toBeNull();
    expect(await db.healthPostAttachment.findUnique({ where: { id: photoId } })).toMatchObject({ status: "published", imageKey: photoKey });
    expect(imageControl.purgePrivateImage).not.toHaveBeenCalledWith({ userId: author.id, mediaId: photoKey });
    expect((await paintingOf(partner, captioned.id)).status).toBe(404);

    // Removed or deleted after the last check, before storing: nothing is stored.
    const removed = await paint((id, mapId) => edit(id, 1, { removeCardIds: [mapId] }));
    expect(await stored(removed.id)).toBeNull();
    const deleted = await paint(id => deletePost(author.request(`posts/${id}`, "DELETE"), context(id)));
    expect(await stored(deleted.id)).toBeNull();

    // Deleting a painted post clears it on the tombstone.
    const painted = await paint();
    const paintingKey = (await stored(painted.id))!.imageKey;
    const otherPhoto = "x/" + randomUUID();
    await db.healthPostAttachment.create({ data: {
      id: randomUUID(), memberId: author.id, postId: painted.id, status: "published", imageKey: otherPhoto,
    } });
    expect((await deletePost(author.request(`posts/${painted.id}`, "DELETE"), context(painted.id))).status).toBe(204);
    expect(await stored(painted.id)).toBeNull();
    expect(imageControl.purgePrivateImage).toHaveBeenCalledWith({ userId: author.id, mediaId: paintingKey });
    expect(imageControl.purgePrivateImage).toHaveBeenCalledWith({ userId: author.id, mediaId: otherPhoto });
    expect(await db.healthPostAttachment.count({ where: { postId: painted.id } })).toBe(0);

    // An older Web's edits leave the painting stored. It is served while the map stays, never after it goes.
    const left = await paint();
    await db.healthPost.update({ where: { id: left.id }, data: { version: { increment: 1 } } });
    expect((await paintingOf(partner, left.id)).status).toBe(200);
    await db.healthPost.update({ where: { id: left.id }, data: { cardsEncrypted: [], version: { increment: 1 } } });
    expect(await stored(left.id)).not.toBeNull();
    expect((await paintingOf(partner, left.id)).status).toBe(404);
    expect((await paintingOf(author, left.id)).status).toBe(404);
    await attachImage(partner.id, left.id, "photo");
    // Signing starts beside the decrypts, before the cards are open, so a link may be made
    // for the stored painting; with no posted map it has no card to ride on and never leaves.
    const withoutMap = (await (await readPost(partner, left.id, "?delivery=signed")).json()).post;
    expect(withoutMap.cards).toEqual([]);
    expect(withoutMap.attachmentId).toBeNull();
    expect(withoutMap.photoDelivery).toBeUndefined();
    expect(JSON.stringify(withoutMap)).not.toMatch(/delivery|https:/iu);
  });

  it("replays an interrupted painting reservation and retires a failed stage without consuming a photo draft", async () => {
    const author = await person();
    enablePainting();
    stubPainters();
    const run = await postRun(author);
    const abandoned = "x/" + randomUUID();
    await db.healthPostAttachment.create({ data: {
      id: randomUUID(), memberId: author.id, postId: run.id, kind: "painting", status: "pending", imageKey: abandoned,
    } });
    const paint = deferred.splice(0)[0]!;
    imageControl.putPrivateImage.mockRejectedValueOnce(new Error("Interrupted stage"));
    await paint();
    expect(imageControl.purgePrivateImage).toHaveBeenCalledWith({ userId: author.id, mediaId: abandoned });
    expect(imageControl.purgePrivateImage).toHaveBeenCalledTimes(2);
    expect(await db.healthPostAttachment.count({ where: { memberId: author.id } })).toBe(0);
    // Retirement fences this publisher even though the parent's version and route still match.
    imageControl.putPrivateImage.mockImplementationOnce(async () => {
      await db.healthPostAttachment.updateMany({ where: { postId: run.id, status: "pending" }, data: { status: "retired" } });
    });
    await paint();
    expect(await stored(run.id)).toBeNull();
    await paint();
    expect(await stored(run.id)).toMatchObject({ status: "published" });
    expect((await readPainting(author.request(`posts/${run.id}/painting?variant=face`), context(run.id))).status).toBe(400);
  });

  const migrate = (memberId: string) => migrateImages(new Request("https://example.test/api/ops/image-migration", {
    method: "POST", headers: { origin: "https://example.test", "content-type": "application/json" }, body: JSON.stringify({ memberId }),
  }));

  it("resumes photo migration after stage, election and old-object purge, and clears an inline painting atomically", async () => {
    const author = await person();
    enablePainting();
    const run = await postRun(author);
    deferred.length = 0;
    const legacy = await fakeSeal({ memberId: author.id, postId: run.id, value: Uint8Array.of(9, 7) });
    await db.healthPost.update({ where: { id: run.id }, data: { paintingEncrypted: legacy } });
    const id = randomUUID();
    const [storageKeyEncrypted] = await crypto.sealHealthTexts([{
      memberId: author.id, table: "health_post_attachment", rowId: id, field: "storage_key", value: "legacy-photo",
    }]);
    await db.healthPostAttachment.create({ data: { id, memberId: author.id, postId: run.id, status: "published", storageKeyEncrypted } });
    const legacyPost = (await (await readPost(author, run.id, "?delivery=signed")).json()).post;
    expect(legacyPost.attachmentId).toBe(id);
    expect(legacyPost).not.toHaveProperty("photoDelivery");
    expect(legacyPost.cards[0].spec.chart).not.toHaveProperty("paintingDelivery");
    expect(imageControl.privateImageDelivery).not.toHaveBeenCalled();
    const photoRow = () => db.healthPostAttachment.findUniqueOrThrow({ where: { id } });
    readPhotoObject.mockResolvedValue({ envelope: "synthetic" });
    vi.spyOn(crypto, "openHealthPhoto").mockImplementation(async () => Uint8Array.of(4, 6));
    const verified = vi.fn().mockResolvedValueOnce(new Response(null, { status: 200, headers: { "content-type": "text/html" } }))
      .mockImplementation(async () => new Response(Uint8Array.of(5), { headers: { "content-type": "image/jpeg" } }));
    vi.stubGlobal("fetch", verified);
    expect((await migrate(author.id)).ok).toBe(false);
    const staged = await photoRow();
    expect(staged.imageKey).toBeNull();
    expect(staged.migrationImageKey).toMatch(/^x\//u);
    expect(staged.storageKeyEncrypted).toBe(storageKeyEncrypted);
    expect(purgePhotoObject).not.toHaveBeenCalled();

    let oldObject = true;
    purgePhotoObject.mockRejectedValueOnce(new Error("Old store offline")).mockImplementationOnce(async () => {
      oldObject = false;
      throw new Error("Purge acknowledgement lost");
    });
    expect((await migrate(author.id)).ok).toBe(false);
    expect(await photoRow()).toMatchObject({ imageKey: staged.migrationImageKey, migrationImageKey: null, storageKeyEncrypted });
    expect(imageControl.putPrivateImage.mock.calls.slice(0, 2).map(([input]) => input.mediaId)).toEqual([staged.migrationImageKey, staged.migrationImageKey]);
    expect((await migrate(author.id)).ok).toBe(false);
    expect(oldObject).toBe(false);
    expect((await photoRow()).storageKeyEncrypted).toBe(storageKeyEncrypted);

    expect(await (await migrate(author.id)).json()).toMatchObject({ photos: { migrated: 1 }, paintings: 1 });
    expect((await photoRow()).storageKeyEncrypted).toBeNull();
    expect(await stored(run.id)).toMatchObject({ memberId: author.id, status: "published" });
    expect((await db.healthPost.findUniqueOrThrow({ where: { id: run.id } })).paintingEncrypted).toBeNull();
    expect(await (await migrate(author.id)).json()).toMatchObject({ photos: { migrated: 0, purged: 0 }, paintings: 0 });
    expect(imageControl.putPrivateImage).toHaveBeenCalledTimes(3);
    expect(verified.mock.calls.every(([url, init]) => url === delivery.url && init.redirect === "error" && init.headers.Accept === "image/jpeg")).toBe(true);
  });

  it("purges the staged migration key when retirement wins during delivery verification", async () => {
    const author = await person(), id = randomUUID();
    const [storageKeyEncrypted] = await crypto.sealHealthTexts([{
      memberId: author.id, table: "health_post_attachment", rowId: id, field: "storage_key", value: "draft-r2",
    }]);
    await db.healthPostAttachment.create({ data: { id, memberId: author.id, storageKeyEncrypted, status: "ready" } });
    readPhotoObject.mockResolvedValue({ envelope: "legacy" });
    vi.spyOn(crypto, "openHealthPhoto").mockResolvedValue(Uint8Array.of(5));
    vi.stubGlobal("fetch", async () => {
      await db.healthPostAttachment.update({ where: { id }, data: { status: "retired" } });
      return new Response(Uint8Array.of(5), { headers: { "content-type": "image/jpeg" } });
    });
    expect(await (await migrate(author.id)).json()).toMatchObject({ photos: { migrated: 0, skipped: 1 } });
    const retired = await db.healthPostAttachment.findUniqueOrThrow({ where: { id } });
    expect(retired.imageKey).toBeNull();
    expect(imageControl.purgePrivateImage).toHaveBeenCalledExactlyOnceWith({ userId: author.id, mediaId: retired.migrationImageKey });
    expect(await (await migrate(author.id)).json()).toMatchObject({ photos: { purged: 1 } });
    expect(purgePhotoObject).toHaveBeenCalledWith(author.id, "draft-r2");
    expect(await db.healthPostAttachment.findUnique({ where: { id } })).toBeNull();
  });

  it("paints a member's unpainted run posts from Ops, as each would have been when posted", async () => {
    const author = await person(), other = await person();
    enablePainting();
    const providers = stubPainters();
    const posted = async () => { const run = await postRun(author); deferred.length = 0; return run; };
    // Posted before paintings were per post: none was made.
    const older = await posted(), newer = await posted(), unmapped = await posted(), painted = await posted();
    expect((await editPost(author.request(`posts/${unmapped.id}`, "PATCH", { expectedVersion: 1, removeCardIds: [unmapped.mapId] }),
      context(unmapped.id))).status).toBe(200);
    const kept = await fakeSeal({ memberId: author.id, postId: painted.id, value: new Uint8Array([7]) });
    await db.healthPost.update({ where: { id: painted.id }, data: { paintingEncrypted: kept } });
    const ops = (body: object) => repaintRuns(new Request("https://www.withmurph.ai/api/ops/run-paintings", {
      method: "POST", headers: { origin: "https://www.withmurph.ai", "content-type": "application/json" }, body: JSON.stringify(body),
    }));

    const response = await ops({ memberId: author.id });
    expect(await response.json()).toEqual({ posts: 2 });
    for (const task of deferred.splice(0)) await task();
    expect(providers.filter(host => host === "api.openai.com")).toHaveLength(2);
    expect(await stored(older.id)).not.toBeNull();
    expect(await stored(newer.id)).not.toBeNull();
    expect(await stored(unmapped.id)).toBeNull();
    expect(new Uint8Array(await (await paintingOf(author, painted.id)).arrayBuffer())).toEqual(Uint8Array.of(7));
    // Nothing left to paint, nobody else's posts, and nothing but a member id.
    expect(await (await ops({ memberId: author.id })).json()).toEqual({ posts: 0 });
    expect(await (await ops({ memberId: other.id })).json()).toEqual({ posts: 0 });
    expect((await ops({ memberId: author.id, postId: older.id })).status).toBe(400);
    expect((await ops({ memberId: "../x" })).status).toBe(400);
    expect(deferred).toHaveLength(0);
  });

  it("paints the first five recorded posts of a UTC day, retries once, and never retries a refusal", async () => {
    const author = await person();
    enablePainting();
    const busy = () => Response.json({ error: { message: "busy", type: "server_error" } }, { status: 500 });
    const refused = () => Response.json({ error: { message: "no", type: "image_generation_user_error", code: "moderation_blocked" } }, { status: 400 });
    const providers = stubPainters({ edits: [busy, () => undefined, refused] });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const runs = [];
    for (let index = 0; index < 6; index++) runs.push(await postRun(author));
    const before = await allowance();
    for (const task of deferred.splice(0)) await task();
    // The first post's painting fails once and succeeds on its retry; the second is refused; three more paint; the sixth is over the day's five.
    expect(providers.filter(host => host === "api.openai.com")).toHaveLength(6);
    expect(await allowance()).toBe(before + 6);
    expect(await Promise.all(runs.map(run => stored(run.id).then(Boolean)))).toEqual([true, false, true, true, true, false]);
    expect(await db.healthPostAttachment.count({ where: { postId: runs[1]!.id } })).toBe(0);
    expect(log).not.toHaveBeenCalled();
  });

  it("shows a frozen recorded chart to existing game partners and closes it after consent withdrawal", async () => {
    const author = await person(), partner = await person(), stranger = await person();
    await pair(author, partner);
    const activity = {
      id: randomUUID(), kind: "cold_plunge", startedAt: "2031-06-12T15:34:00Z",
      elapsedSec: 189, movingSec: 163, heartRate: { lowBpm: 83, avgBpm: 94, peakBpm: 109, perMinute: [90, 95, null, 97] },
    };
    const preview = await previewActivity(author.request("activities/cards", "POST", { activity }));
    expect(preview.status).toBe(200);
    const { cards: [card] } = await preview.json();
    const pick = { candidateId: card.candidateId, specRevision: card.specRevision, option: "original" };
    const body = { id: randomUUID(), activity, cards: [pick] };
    expect((await post(author.request("posts", "POST", body))).status).toBe(200);
    const shared = await readPost(partner, body.id);
    expect(shared.status).toBe(200);
    expect(await shared.json()).toMatchObject({ post: { cards: [{
      id: pick.candidateId, specRevision: pick.specRevision,
      spec: { kind: "activity_heart_rate", chart: { type: "heart_rate", perMinute: activity.heartRate.perMinute } },
    }] } });
    expect((await readPost(stranger, body.id)).status).toBe(404);
    await revokeHostedConsentScope({ memberId: author.id, scope: "launch.health-data", prisma: db });
    expect((await readPost(partner, body.id)).status).toBe(404);
    const own = await readPost(author, body.id);
    expect(own.status).toBe(200);
    expect((await own.json()).post).toEqual({ id: body.id, createdAt: expect.any(String), version: 1 });
  });

  it("admits current partners and removes posts in both directions after a hide or block", async () => {
    const author = await person(), partner = await person(), stranger = await person();
    await pair(author, partner);
    const own = await share(author), other = await share(partner);
    expect((await readPost(partner, own)).status).toBe(200);
    expect((await readPost(stranger, own)).status).toBe(404);
    const profileOfAuthor = (viewer: Person) => profile(viewer.request("people/" + author.id + "/profile"), memberContext(author.id));
    vi.spyOn(board, "readPairBoard").mockRejectedValueOnce(new Error("Synthetic board failure"));
    expect(await (await profileOfAuthor(partner)).json()).toMatchObject({ memberId: author.id, numbers: null, posts: [{ id: own }] });
    expect((await profileOfAuthor(stranger)).status).toBe(404);

    const target = memberContext(partner.id);
    expect((await hide(author.request("hides/" + partner.id, "PUT"), target)).ok).toBe(true);
    expect((await readPost(partner, own)).status).toBe(404);
    expect((await readPost(author, other)).status).toBe(404);
    expect((await profileOfAuthor(partner)).status).toBe(404);
    expect((await unhide(author.request("hides/" + partner.id, "DELETE"), target)).ok).toBe(true);
    expect((await readPost(partner, own)).status).toBe(200);

    await db.gameBlock.create({ data: { blockerMemberId: partner.id, blockedMemberId: author.id } });
    expect((await readPost(partner, own)).status).toBe(404);
    expect((await readPost(author, other)).status).toBe(404);
    vi.stubEnv("MURPH_GAME_ENABLED", "false");
    expect((await feed(author.request("feed"))).status).toBe(404);
  });

  it.each(["left game", "withdrawn consent"] as const)("rechecks after opening the page when the author has %s", async change => {
    const author = await person(), viewer = await person();
    const gameId = await pair(author, viewer);
    const id = await share(author);
    const open = crypto.openHealthPostPageTexts;
    let changed = false;
    vi.spyOn(crypto, "openHealthPostPageTexts").mockImplementation(async (...args) => {
      const values = await open(...args);
      if (!changed && args[0].some(entry => entry.rowId === id)) {
        changed = true;
        if (change === "left game") {
          await db.gamePlayer.updateMany({ where: { gameId, memberId: author.id }, data: { leftAt: new Date() } });
        } else {
          await revokeHostedConsentScope({ memberId: author.id, scope: "launch.health-data", prisma: db });
        }
      }
      return values;
    });
    const response = await feed(viewer.request("feed"));
    expect(changed).toBe(true);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ posts: [] });
    expect((await readPost(viewer, id)).status).toBe(404);
    expect((await deletePost(author.request("posts/" + id, "DELETE"), context(id))).status).toBe(204);
    expect(await db.healthPost.findUnique({ where: { id } })).toMatchObject({ deletedAt: expect.any(Date), captionEncrypted: null });
  });

  it("returns 404 for a hidden parent without reading its comment history", async () => {
    const poster = await person(), reader = await person();
    await pair(poster, reader);
    const postId = await share(poster);
    await db.$executeRaw`INSERT INTO health_post_comment (id, post_id, author_member_id, body_encrypted)
      SELECT gen_random_uuid(), ${postId}::uuid, ${poster.id}, 'unopened-fixture' FROM generate_series(1, 1024)`;
    await db.healthFeedHide.create({ data: { memberId: poster.id, hiddenMemberId: reader.id } });

    const query = vi.spyOn(db, "$queryRaw");
    const opening = vi.spyOn(crypto, "openHealthTexts");
    const response = await comments(reader.request(`posts/${postId}/comments`), context(postId));
    expect(response.status).toBe(404);
    const statements = query.mock.calls.map(([sql]) => "sql" in sql ? sql.sql : sql.join(" "));
    expect(statements.some(sql => /\bhealth_post\b/u.test(sql))).toBe(true);
    expect(statements.some(sql => /\bhealth_post_comment\b/u.test(sql))).toBe(false);
    expect(opening).not.toHaveBeenCalled();
  });

  it.each(["poster", "commenter"] as const)("rechecks comments when the %s withdraws consent during opening", async role => {
    const poster = await person(), commenter = await person(), reader = await person();
    await pair(poster, reader);
    await pair(poster, commenter);
    const postId = await share(poster), id = randomUUID();
    expect((await comment(commenter.request(`posts/${postId}/comments`, "POST", {
      id, body: "Synthetic comment for the access check.",
    }), context(postId))).status).toBe(200);
    const open = crypto.openHealthTexts;
    const opening = vi.spyOn(crypto, "openHealthTexts").mockImplementationOnce(async (...args) => {
      expect(args[0].map(entry => entry.rowId)).toEqual([id]);
      const bodies = await open(...args);
      await revokeHostedConsentScope({ memberId: role === "poster" ? poster.id : commenter.id, scope: "launch.health-data", prisma: db });
      return bodies;
    });

    const response = await comments(reader.request(`posts/${postId}/comments`), context(postId));
    expect(opening).toHaveBeenCalledOnce();
    expect(response.status).toBe(role === "poster" ? 404 : 200);
    if (role === "commenter") expect(await response.json()).toEqual({ comments: [], ancestors: [], nextCursor: null });
  });

  it("shows poster-only comments to their two participants and respects commenter hides and blocks", async () => {
    const author = await person(), commenter = await person(), reader = await person();
    await pair(author, commenter);
    await pair(author, reader);
    const postId = await share(author);
    const ids = { everyone: randomUUID(), poster: randomUUID() };
    for (const visibility of ["everyone", "poster"] as const) {
      const result = await comment(commenter.request(`posts/${postId}/comments`, "POST", {
        id: ids[visibility], visibility, body: "That sounds peaceful.",
      }), context(postId));
      expect(result.status).toBe(200);
    }
    expect(new Set(await commentIds(author, postId))).toEqual(new Set(Object.values(ids)));
    expect(new Set(await commentIds(commenter, postId))).toEqual(new Set(Object.values(ids)));
    expect(await commentIds(reader, postId)).toEqual([ids.everyone]);

    await db.healthFeedHide.create({ data: { memberId: commenter.id, hiddenMemberId: reader.id } });
    expect(await commentIds(reader, postId)).toEqual([]);
    await db.healthFeedHide.delete({ where: { memberId_hiddenMemberId: { memberId: commenter.id, hiddenMemberId: reader.id } } });
    await db.gameBlock.create({ data: { blockerMemberId: reader.id, blockedMemberId: commenter.id } });
    expect(await commentIds(reader, postId)).toEqual([]);
    await db.game.deleteMany({ where: { id: { in: games } } });
    await db.hostedMember.delete({ where: { id: commenter.id } });
    expect(await db.healthPostComment.count({ where: { postId } })).toBe(0);
    expect(await db.healthPost.count({ where: { id: postId } })).toBe(1);
  });

  it("keeps a poster's answer with its recipient after the original is removed", async () => {
    const poster = await person("Velpin"), recipient = await person("Rulven"), peer = await person();
    const sharedGame = await pair(poster, recipient);
    await pair(poster, peer);
    const postId = await share(poster);
    const source = await addComment(recipient, postId, { visibility: "poster" });
    const reply = await addComment(poster, postId, { replyTo: source, visibility: "everyone" });
    const publicComment = await addComment(poster, postId);
    const expectedReply = { id: reply, authorMemberId: poster.id, firstName: "Velpin", visibility: "poster",
      recipientMemberId: recipient.id, recipientFirstName: "Rulven" };
    for (const viewer of [poster, recipient]) {
      const rows = await readComments(viewer, postId);
      expect(rows).toHaveLength(3);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining(expectedReply),
        expect.objectContaining({ id: source, visibility: "poster", recipientMemberId: null, recipientFirstName: null }),
        expect.objectContaining({ id: publicComment, visibility: "everyone", recipientMemberId: null, recipientFirstName: null }),
      ]));
    }
    expect(await commentIds(peer, postId)).toEqual([publicComment]);

    expect((await deleteComment(recipient.request("comments/" + source, "DELETE"), context(source))).status).toBe(204);
    const replay = await submitComment(poster, postId, reply, { replyTo: source });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ id: reply });
    for (const viewer of [poster, recipient]) {
      const rows = await readComments(viewer, postId);
      expect(rows).toHaveLength(2);
      expect(rows.find(row => row.id === reply)).toMatchObject(expectedReply);
    }
    expect(await commentIds(peer, postId)).toEqual([publicComment]);

    await db.game.delete({ where: { id: sharedGame } });
    await db.hostedMember.delete({ where: { id: recipient.id } });
    expect(await db.healthPostComment.findUnique({ where: { id: reply } })).toBeNull();
    expect(await commentIds(poster, postId)).toEqual([publicComment]);
  });

  it("rejects ineligible reply targets and refuses to replay a different audience", async () => {
    const poster = await person(), recipient = await person(), peer = await person();
    await pair(poster, recipient);
    await pair(poster, peer);
    const postId = await share(poster), otherPostId = await share(poster);
    const source = await addComment(recipient, postId, { visibility: "poster" });
    const otherRecipient = await addComment(peer, postId, { visibility: "poster" });
    const foreign = await addComment(recipient, otherPostId, { visibility: "poster" });
    const own = await addComment(poster, postId, { visibility: "poster" });
    const reply = await addComment(poster, postId, { replyTo: source });
    const denied = async (who: Person, replyTo: string) => {
      const id = randomUUID();
      const response = await submitComment(who, postId, id, { replyTo });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: "HEALTH_NOT_FOUND" } });
      expect(await db.healthPostComment.findUnique({ where: { id } })).toBeNull();
    };
    await denied(recipient, source);
    await denied(peer, source);
    for (const target of [foreign, own, reply, randomUUID()]) await denied(poster, target);
    for (const response of [
      await submitComment(poster, postId, own, { replyTo: source }),
      await submitComment(poster, postId, reply),
      await submitComment(poster, postId, reply, { replyTo: otherRecipient }),
    ]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "HEALTH_WRITE_CONFLICT" } });
    }
    expect(await commentIds(peer, postId)).not.toContain(reply);
    expect(await commentIds(recipient, postId)).not.toContain(own);

    await db.healthFeedHide.create({ data: { memberId: recipient.id, hiddenMemberId: poster.id } });
    await denied(poster, source);
    await db.healthFeedHide.deleteMany({ where: { memberId: recipient.id } });
    expect((await deleteComment(recipient.request("comments/" + source, "DELETE"), context(source))).status).toBe(204);
    await denied(poster, source);
  });

  it("fans out public replies from the winning insert and deduplicates the poster and parent author", async () => {
    const poster = await person(), writer = await person(), peer = await person();
    await pair(poster, writer);
    await pair(poster, peer);
    const postId = await share(poster);
    const pushes = await captureCommentPushes([poster, writer, peer]);
    const parent = await addComment(writer, postId);
    await pushes(postId, parent, [[poster, "comment"]]);

    const id = randomUUID();
    expect((await submitComment(peer, postId, id, { replyTo: parent, visibility: "poster" })).status).toBe(400);
    expect(await db.healthPostComment.count({ where: { id } })).toBe(0);
    const send = () => submitComment(peer, postId, id, { replyTo: parent });
    expect((await Promise.all([send(), send()])).map(response => response.status)).toEqual([200, 200]);
    expect(await db.healthPostComment.findUniqueOrThrow({ where: { id } })).toMatchObject({
      parentCommentId: parent, visibility: "everyone", recipientMemberId: null,
    });
    await pushes(postId, id, [[poster, "comment"], [writer, "reply"]]);
    expect((await submitComment(peer, postId, id, { replyTo: parent, visibility: "poster" })).status).toBe(400);
    const self = await addComment(writer, postId, { replyTo: parent });
    await pushes(postId, self, [[poster, "comment"]]);
    const answer = await addComment(poster, postId, { replyTo: parent });
    await pushes(postId, answer, [[writer, "reply"]]);
    const followup = await addComment(peer, postId, { replyTo: answer });
    await pushes(postId, followup, [[poster, "reply"]]);

    const revoked = await addComment(peer, postId, { replyTo: parent });
    await db.healthFeedHide.create({ data: { memberId: writer.id, hiddenMemberId: peer.id } });
    await pushes(postId, revoked, [[poster, "comment"]]);
    const withdrawn = await addComment(poster, postId, { replyTo: parent });
    expect((await deleteComment(poster.request("comments/" + withdrawn, "DELETE"), context(withdrawn))).status).toBe(204);
    await pushes(postId, withdrawn, []);
    const removedPost = await addComment(peer, postId, { replyTo: answer });
    expect((await deletePost(poster.request("posts/" + postId, "DELETE"), context(postId))).status).toBe(204);
    await pushes(postId, removedPost, []);
  });

  it("alternates a private thread between its participants and rechecks the recipient before each push", async () => {
    const poster = await person(), friend = await person(), peer = await person();
    await pair(poster, friend);
    await pair(poster, peer);
    const postId = await share(poster);
    const pushes = await captureCommentPushes([poster, friend, peer]);
    const root = await addComment(friend, postId, { visibility: "poster" });
    await pushes(postId, root, [[poster, "comment"]]);
    const answer = await addComment(poster, postId, { replyTo: root, visibility: "everyone" });
    expect((await deleteComment(friend.request("comments/" + root, "DELETE"), context(root))).status).toBe(204);
    await pushes(postId, answer, [[friend, "reply"]]);
    const followup = await addComment(friend, postId, { replyTo: answer });
    await pushes(postId, followup, [[poster, "reply"]]);
    for (const actor of [poster, peer]) expect((await submitComment(actor, postId, randomUUID(), { replyTo: answer })).status).toBe(404);
    for (const actor of [friend, peer]) expect((await submitComment(actor, postId, randomUUID(), { replyTo: followup })).status).toBe(404);
    const last = await addComment(poster, postId, { replyTo: followup });
    for (const who of [poster, friend]) {
      const page = await commentPage(who, postId);
      expect(page.comments).toMatchObject([
        { id: last, parentId: followup, visibility: "poster", recipientMemberId: friend.id },
        { id: followup, parentId: answer, visibility: "poster", recipientMemberId: null },
        { id: answer, parentId: root, visibility: "poster", recipientMemberId: friend.id },
      ]);
      expect(page.ancestors).toEqual([{ id: root, parentId: null, postId, deleted: true, createdAt: expect.any(String) }]);
    }
    expect(await commentPage(peer, postId)).toEqual({ comments: [], ancestors: [], nextCursor: null });
    await db.healthFeedHide.create({ data: { memberId: friend.id, hiddenMemberId: poster.id } });
    await pushes(postId, last, []);
  });

  it("preserves old unlinked private receipts after withdrawal and binds new receipts to the exact parent", async () => {
    const poster = await person(), friend = await person();
    await pair(poster, friend);
    const postId = await share(poster);
    const source = await addComment(friend, postId, { visibility: "poster" });
    const other = await addComment(friend, postId, { visibility: "poster" });
    const pushes = await captureCommentPushes([poster, friend]);
    const id = await addComment(poster, postId, { replyTo: source });
    expect((await submitComment(poster, postId, id, { replyTo: other })).status).toBe(409);
    // Model a rolling-deploy writer that stored only the recipient and claimed the push.
    await db.healthPostComment.update({ where: { id }, data: { parentCommentId: null } });
    expect((await submitComment(poster, postId, id, { replyTo: source })).status).toBe(200);
    await pushes(postId, id, [[friend, "reply"]]);
    expect((await deleteComment(friend.request("comments/" + source, "DELETE"), context(source))).status).toBe(204);
    const replay = await submitComment(poster, postId, id, { replyTo: source, visibility: "everyone" });
    expect(await replay.json()).toEqual({ id });
    expect(await db.healthPostComment.findUniqueOrThrow({ where: { id } })).toMatchObject({ parentCommentId: null });
    await pushes(postId, id, []);
  });

  it("returns only structural keys for consecutive unavailable ancestors and drops them with the last descendant", async () => {
    const poster = await person(), first = await person(), second = await person(), reader = await person();
    for (const friend of [first, second, reader]) await pair(poster, friend);
    const postId = await share(poster);
    const root = await addComment(first, postId);
    const middle = await addComment(second, postId, { replyTo: root });
    const leaf = await addComment(poster, postId, { replyTo: middle });
    expect((await deleteComment(first.request("comments/" + root, "DELETE"), context(root))).status).toBe(204);
    await db.healthFeedHide.create({ data: { memberId: reader.id, hiddenMemberId: second.id } });
    const open = crypto.openHealthTexts;
    const bodies = vi.spyOn(crypto, "openHealthTexts");
    const identities = vi.spyOn(gameCrypto, "openGameTexts");
    const page = await commentPage(reader, postId);
    expect(page.comments.map(row => row.id)).toEqual([leaf]);
    expect(page.ancestors).toEqual([
      { id: middle, postId, parentId: root, createdAt: expect.any(String), hidden: true },
      { id: root, postId, parentId: null, createdAt: expect.any(String), deleted: true },
    ]);
    expect(bodies.mock.calls.flatMap(([entries]) => entries.map(entry => entry.rowId))).toEqual([leaf]);
    expect(identities.mock.calls.flatMap(([entries]) => entries.map(entry => entry.memberId))).toEqual([poster.id]);
    bodies.mockImplementationOnce(async (...args) => {
      const values = await open(...args);
      await db.healthPostComment.update({ where: { id: leaf }, data: { deletedAt: new Date(), bodyEncrypted: null } });
      return values;
    });
    expect(await commentPage(reader, postId)).toEqual({ comments: [], ancestors: [], nextCursor: null });
  });

  it.each(["hidden", "deleted"] as const)("replaces a parent that becomes %s during opening with a sparse ancestor", async reason => {
    const poster = await person(), writer = await person(), reader = await person();
    await pair(poster, writer);
    await pair(poster, reader);
    const postId = await share(poster);
    const parent = await addComment(writer, postId);
    const child = await addComment(reader, postId, { replyTo: parent });
    const open = crypto.openHealthTexts;
    vi.spyOn(crypto, "openHealthTexts").mockImplementationOnce(async (...args) => {
      const values = await open(...args);
      if (reason === "hidden") await db.healthFeedHide.create({ data: { memberId: reader.id, hiddenMemberId: writer.id } });
      else await db.healthPostComment.update({ where: { id: parent }, data: { deletedAt: new Date(), bodyEncrypted: null } });
      return values;
    });
    const page = await commentPage(reader, postId);
    expect(page.comments.map(row => row.id)).toEqual([child]);
    expect(page.ancestors).toEqual([{ id: parent, postId, parentId: null, createdAt: expect.any(String), [reason]: true }]);
  });

  it("detaches surviving public replies on account erasure and retains the post cascade", async () => {
    const poster = await person(), writer = await person(), friend = await person();
    const shared = await pair(poster, writer);
    await pair(poster, friend);
    const postId = await share(poster);
    const root = await addComment(writer, postId);
    const child = await addComment(friend, postId, { replyTo: root });
    const leaf = await addComment(poster, postId, { replyTo: child });
    await db.game.delete({ where: { id: shared } });
    await db.hostedMember.delete({ where: { id: writer.id } });
    const page = await commentPage(friend, postId);
    expect(page.comments).toMatchObject([{ id: leaf, parentId: child }, { id: child, parentId: null }]);
    expect(page.ancestors).toEqual([]);
    expect((await submitComment(friend, postId, child, { replyTo: root })).status).toBe(409);
    await db.healthPost.delete({ where: { id: postId } });
    expect(await db.healthPostComment.count({ where: { postId } })).toBe(0);
  });

  it("serializes a new reply with withdrawal of its parent", async () => {
    const poster = await person(), friend = await person();
    await pair(poster, friend);
    const postId = await share(poster);
    const parent = await addComment(friend, postId), id = randomUUID();
    const [reply, removal] = await Promise.all([
      submitComment(poster, postId, id, { replyTo: parent }),
      deleteComment(friend.request("comments/" + parent, "DELETE"), context(parent)),
    ]);
    expect(removal.status).toBe(204);
    expect([200, 404]).toContain(reply.status);
    const page = await commentPage(poster, postId);
    expect(page.comments.map(row => row.id)).toEqual(reply.ok ? [id] : []);
    expect(page.ancestors).toEqual(reply.ok ? [{ id: parent, parentId: null, postId, createdAt: expect.any(String), deleted: true }] : []);
  });

  it("pages tied timestamps beyond 300 and adds readable off-page ancestors without changing legacy cursors", async () => {
    const poster = await person(), postId = await share(poster);
    const ids = Array.from({ length: 303 }, () => randomUUID()).sort().reverse();
    const createdAt = new Date();
    const sealed = await crypto.sealHealthTexts(ids.map(rowId => ({
      memberId: poster.id, table: "health_post_comment", rowId, field: "body", value: "Synthetic page entry",
    })));
    const root = ids[302], middle = ids[301];
    await db.healthPostComment.createMany({ data: ids.map((id, index) => ({
      id, postId, authorMemberId: poster.id, createdAt, bodyEncrypted: sealed[index],
      parentCommentId: index < 2 ? middle : id === middle ? root : null,
    })) });
    const page = await commentPage(poster, postId);
    expect(page.comments.map(row => row.id)).toEqual(ids.slice(0, 20));
    expect(page.ancestors).toMatchObject([
      { id: middle, parentId: root, body: "Synthetic page entry", authorMemberId: poster.id },
      { id: root, parentId: null, body: "Synthetic page entry", authorMemberId: poster.id },
    ]);
    // Issue a cursor using the pre-thread wire format and resume through the live route.
    const collection = "comments:" + postId;
    const [legacy] = await crypto.sealHealthTexts([{ memberId: poster.id, table: "health_post", rowId: collection,
      field: "page_cursor", value: [collection, createdAt.toISOString(), ids[19]].join("|") }]);
    let cursor: string | null = Buffer.from(legacy).toString("base64url");
    const chronological = page.comments.map(row => row.id).reverse();
    expect(page.nextCursor).toEqual(expect.any(String));
    while (cursor) {
      const next = await commentPage(poster, postId, cursor);
      expect(next.comments.map(row => row.id)).toEqual(ids.slice(chronological.length, chronological.length + 20));
      chronological.unshift(...next.comments.map(row => row.id).reverse());
      cursor = next.nextCursor;
    }
    expect(chronological).toEqual([...ids].reverse());
  });

  it("masks a recipient's name when access changes while the poster opens a private reply", async () => {
    const poster = await person(), recipient = await person("Eldriq");
    await pair(poster, recipient);
    const postId = await share(poster);
    const source = await addComment(recipient, postId, { visibility: "poster" });
    const reply = await addComment(poster, postId, { replyTo: source });
    expect((await deleteComment(recipient.request("comments/" + source, "DELETE"), context(source))).status).toBe(204);

    const open = gameCrypto.openGameTexts;
    const opening = vi.spyOn(gameCrypto, "openGameTexts").mockImplementation(async (...args) => {
      const result = await open(...args);
      if (args[0].some(entry => entry.memberId === recipient.id && entry.value)) {
        await db.healthFeedHide.create({ data: { memberId: recipient.id, hiddenMemberId: poster.id } });
      }
      return result;
    });
    const expected = [expect.objectContaining({ id: reply, recipientMemberId: recipient.id, recipientFirstName: null })];
    expect(await readComments(poster, postId)).toEqual(expected);
    expect(opening.mock.calls.flatMap(([entries]) => entries)).toContainEqual(
      expect.objectContaining({ memberId: recipient.id, field: "first_name", value: expect.any(String) }),
    );
    opening.mockClear();
    expect(await readComments(poster, postId)).toEqual(expected);
    expect(opening.mock.calls.flatMap(([entries]) => entries)).not.toContainEqual(
      expect.objectContaining({ memberId: recipient.id, field: "first_name", value: expect.any(String) }),
    );
    expect((await comments(recipient.request(`posts/${postId}/comments`), context(postId))).status).toBe(404);
  });

  it("rechecks the commenter's relationship with the poster for a third reader", async () => {
    const author = await person(), commenter = await person(), reader = await person();
    const sharedGame = await pair(author, commenter);
    await pair(author, reader);
    const postId = await share(author), id = randomUUID();
    const response = await comment(commenter.request(`posts/${postId}/comments`, "POST", { id, body: "Great work." }), context(postId));
    expect(response.status).toBe(200);
    expect(await commentIds(reader, postId)).toEqual([id]);

    await db.gameBlock.create({ data: { blockerMemberId: author.id, blockedMemberId: commenter.id } });
    expect(await commentIds(reader, postId)).toEqual([]);
    await db.gameBlock.deleteMany({ where: { blockerMemberId: author.id, blockedMemberId: commenter.id } });
    await db.healthFeedHide.create({ data: { memberId: commenter.id, hiddenMemberId: author.id } });
    expect(await commentIds(reader, postId)).toEqual([]);
    await db.healthFeedHide.deleteMany({ where: { memberId: commenter.id, hiddenMemberId: author.id } });
    expect(await commentIds(reader, postId)).toEqual([id]);
    await db.gamePlayer.updateMany({ where: { gameId: sharedGame, memberId: commenter.id }, data: { leftAt: new Date() } });
    expect(await commentIds(reader, postId)).toEqual([]);
  });

  it("requires the viewer's current health consent to add or remove a cheer", async () => {
    const author = await person(), viewer = await person();
    await pair(author, viewer);
    const first = await share(author), second = await share(author);
    expect((await cheer(viewer.request(`posts/${first}/cheer`, "PUT"), context(first))).status).toBe(204);
    await revokeHostedConsentScope({ memberId: viewer.id, scope: "launch.health-data", prisma: db });

    const add = await cheer(viewer.request(`posts/${second}/cheer`, "PUT"), context(second));
    const remove = await uncheer(viewer.request(`posts/${first}/cheer`, "DELETE"), context(first));
    for (const response of [add, remove]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "HOSTED_CONSENT_REQUIRED" } });
    }
    expect(await db.healthPostCheer.findMany({ where: { memberId: viewer.id }, select: { postId: true } }))
      .toEqual([{ postId: first }]);
    expect(await db.healthPost.findUniqueOrThrow({ where: { id: second }, select: { cheerPushClaimedAt: true } }))
      .toEqual({ cheerPushClaimedAt: null });
  });

  it("keeps only the author's deletion receipt when health consent is withdrawn", async () => {
    const author = await person(), partner = await person();
    await pair(author, partner);
    const id = await share(author);
    await attachImage(author.id, id, "photo");
    const open = crypto.openHealthTexts;
    const opening = vi.spyOn(crypto, "openHealthTexts").mockImplementationOnce(async (...args) => {
      const values = await open(...args);
      await revokeHostedConsentScope({ memberId: author.id, scope: "launch.health-data", prisma: db });
      return values;
    });
    const receipt = { id, createdAt: expect.any(String), version: 1 };
    expect(await (await readPost(author, id, "?delivery=signed")).json()).toEqual({ post: receipt });
    opening.mockClear();
    imageControl.privateImageDelivery.mockClear();
    expect((await (await feed(author.request("feed?delivery=signed"))).json()).posts).toEqual([receipt]);
    const ownProfile = await profile(author.request(`people/${author.id}/profile?delivery=signed`), memberContext(author.id));
    expect((await ownProfile.json()).posts).toEqual([receipt]);
    expect(imageControl.privateImageDelivery).not.toHaveBeenCalled();
    expect(opening.mock.calls.flatMap(([entries]) => entries)).toEqual([]);
    expect((await readPost(partner, id)).status).toBe(404);
    expect((await comments(author.request(`posts/${id}/comments`), context(id))).status).toBe(404);
    expect((await deletePost(author.request(`posts/${id}`, "DELETE"), context(id))).status).toBe(204);
    expect((await readPost(author, id)).status).toBe(404);
  });

  it("freezes the selected server variant and conflicts on a replaced win set", async () => {
    const author = await person(), viewer = await person();
    await pair(author, viewer);
    const day = new Date().toISOString().slice(0, 10);
    const candidates = prepareHealthCandidates(author.id, generateHealthWins({
      member: { today: day, age: null, sex: null, wearableProvider: null },
      sessions: Array.from({ length: 3 }, () => ({ date: day, type: "walk", minutes: 23 })),
    }));
    expect(candidates).toHaveLength(1);
    const setRevision = randomUUID();
    const [candidatesEncrypted] = await crypto.sealHealthTexts([{
      memberId: author.id, table: "health_win_set", rowId: setRevision, field: "candidates", value: JSON.stringify(candidates),
    }]);
    await db.healthWinSet.create({ data: {
      memberId: author.id, day, revision: setRevision, sourceRevision: "synthetic-revision", candidatesEncrypted,
    } });
    const pick = await wins(author.request("wins"));
    expect(pick.status).toBe(200);
    const set = await pick.json();
    expect(set.setRevision).toBe(setRevision);
    const candidateId = set.candidates[0].id;
    const selection = { candidateId, option: "hide_numbers" };
    const changed = await change(author.request("wins/" + candidateId + "/change", "POST", {
      setRevision, option: selection.option,
    }), context(candidateId));
    const { card } = await changed.json();
    expect(card.chart.type).toBe("hidden");
    const body = { id: randomUUID(), setRevision, cards: [selection] };
    expect((await post(author.request("posts", "POST", body))).status).toBe(200);
    await db.healthWinSet.update({ where: { memberId_day: { memberId: author.id, day } },
      data: { revision: randomUUID() } });
    expect((await post(author.request("posts", "POST", { ...body, id: randomUUID() }))).status).toBe(409);
    expect((await post(author.request("posts", "POST", body))).status).toBe(200);
    const read = await readPost(viewer, body.id);
    expect(read.status).toBe(200);
    const published = (await read.json()).post.cards;
    expect(published).toMatchObject([{ id: candidateId, specRevision: card.specRevision, spec: { chart: { type: "hidden" } } }]);
    expect(JSON.stringify(published)).not.toContain("totalMinutes");
  });

  it("cascades posts and interactions through both member and post ownership", async () => {
    const owner = await person(), peer = await person(), other = await person();
    const deleted = await share(owner), kept = await share(peer);
    await db.healthPostCheer.createMany({ data: [
      { postId: deleted, memberId: peer.id }, { postId: kept, memberId: owner.id },
    ] });
    await db.healthPostComment.createMany({ data: [
      { id: randomUUID(), postId: deleted, authorMemberId: peer.id, bodyEncrypted: "synthetic-envelope" },
      { id: randomUUID(), postId: kept, authorMemberId: owner.id, bodyEncrypted: "synthetic-envelope" },
    ] });
    await db.healthFeedHide.createMany({ data: [
      { memberId: owner.id, hiddenMemberId: peer.id }, { memberId: other.id, hiddenMemberId: owner.id },
    ] });
    await db.healthWinSet.create({ data: { memberId: owner.id, day: "2032-08-16", revision: randomUUID(),
      sourceRevision: "synthetic-digest", candidatesEncrypted: "synthetic-envelope" } });
    // The account service purges photo objects first. These assertions cover its subsequent member cascade.
    await db.hostedMember.delete({ where: { id: owner.id } });
    expect(await db.healthPost.findUnique({ where: { id: deleted } })).toBeNull();
    expect(await db.healthPost.count({ where: { id: kept } })).toBe(1);
    expect(await db.healthPostCheer.count({ where: { postId: { in: [deleted, kept] } } })).toBe(0);
    expect(await db.healthPostComment.count({ where: { postId: { in: [deleted, kept] } } })).toBe(0);
    expect(await db.healthFeedHide.count({ where: { OR: [{ memberId: owner.id }, { hiddenMemberId: owner.id }] } })).toBe(0);
    expect(await db.healthWinSet.count({ where: { memberId: owner.id } })).toBe(0);
  });

  it("keeps neighboring posts readable when a caption or a frozen card cannot open", async () => {
    const author = await person(), viewer = await person();
    await pair(author, viewer);
    const healthy = await share(author);
    const badCaption = randomUUID(), badCard = randomUUID();
    const cardsEncrypted = await crypto.sealHealthTexts([{
      memberId: author.id, table: "health_post", rowId: badCard, field: "card:0", value: "{}",
    }]);
    await db.healthPost.createMany({ data: [
      { id: badCaption, authorMemberId: author.id, captionEncrypted: "invalid-stored-field" },
      { id: badCard, authorMemberId: author.id, cardsEncrypted },
    ] });
    const list = await feed(viewer.request("feed"));
    expect(list.status).toBe(200);
    expect((await list.json()).posts).toMatchObject([{ id: healthy }]);
    const page = await profile(viewer.request(`people/${author.id}/profile`), memberContext(author.id));
    expect((await page.json()).posts).toMatchObject([{ id: healthy }]);
    expect((await readPost(viewer, badCaption)).status).toBe(503);
  });

  it("can continue after every post on a page is unreadable", async () => {
    const author = await person();
    const older = await share(author);
    await db.healthPost.createMany({ data: Array.from({ length: 20 }, () => ({
      id: randomUUID(), authorMemberId: author.id, createdAt: new Date(Date.now() + 60_000),
      captionEncrypted: "invalid-stored-field",
    })) });
    const first = await (await feed(author.request("feed"))).json();
    expect(first.posts).toEqual([]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const next = await feed(author.request("feed?cursor=" + encodeURIComponent(first.nextCursor)));
    expect(await next.json()).toMatchObject({ posts: [{ id: older }], nextCursor: null });
  });

  it("paginates equal timestamps without duplicates when the cursor post is deleted", async () => {
    const author = await person();
    const createdAt = new Date();
    const ids = Array.from({ length: 23 }, () => randomUUID()).sort().reverse();
    await db.healthPost.createMany({ data: ids.map(id => ({ id, createdAt, authorMemberId: author.id })) });
    const page = async (path: string) => {
      const response = await feed(author.request(path));
      expect(response.status).toBe(200);
      return await response.json() as { posts: { id: string }[]; nextCursor: string | null };
    };
    const first = await page("feed");
    expect(first.posts.map(post => post.id)).toEqual(ids.slice(0, 20));
    expect(first.nextCursor).toBeTypeOf("string");
    await db.healthPost.update({ where: { id: first.posts[19].id }, data: { deletedAt: new Date() } });
    const last = await page("feed?cursor=" + encodeURIComponent(first.nextCursor!));
    expect(last.posts.map(post => post.id)).toEqual(ids.slice(20));
    expect(last.nextCursor).toBeNull();
  });
  it("continues past a whole page revoked during opening without disclosing its posts", async () => {
    const author = await person(), viewer = await person();
    await pair(author, viewer);
    const older = await share(viewer);
    const ids = Array.from({ length: 20 }, () => randomUUID());
    const ciphertext = await crypto.sealHealthTexts(ids.map(rowId => ({
      memberId: author.id, table: "health_post", rowId, field: "caption", value: "A morning in the garden.",
    })));
    const createdAt = new Date(Date.now() + 60_000);
    await db.healthPost.createMany({ data: ids.map((id, index) => ({
      id, authorMemberId: author.id, createdAt, captionEncrypted: ciphertext[index],
    })) });
    const open = crypto.openHealthPostPageTexts;
    vi.spyOn(crypto, "openHealthPostPageTexts").mockImplementation(async (...args) => {
      const values = await open(...args);
      if (args[0].some(entry => entry.memberId === author.id)) {
        await db.healthFeedHide.create({ data: { memberId: viewer.id, hiddenMemberId: author.id } });
      }
      return values;
    });
    const first = await feed(viewer.request("feed"));
    expect(first.status).toBe(200);
    const page = await first.json();
    expect(page.posts).toEqual([]);
    expect(page.nextCursor).toEqual(expect.any(String));
    const path = "feed?cursor=" + encodeURIComponent(page.nextCursor);
    const second = await feed(viewer.request(path));
    expect(await second.json()).toMatchObject({ posts: [{ id: older }], nextCursor: null });
    expect((await feed(author.request(path))).status).toBe(400);
  });

});
