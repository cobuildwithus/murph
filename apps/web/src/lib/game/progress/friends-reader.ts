import "server-only";
import { ProgressReadTiming, progressReads } from "./read-timing";
import { after } from "next/server";
import { runWithFreshHostedDomainRootUnwrapCache } from "../../hosted-crypto/domain-root-unwrap-cache";
import { toLocalDayKey } from "@murphai/contracts";
import type { HostedNativeMemberAuth } from "../../better-auth/native-auth";
import type { ClientUnits } from "../../companion/client-info";
import { assertBrowserVaultMemberAuthority } from "../../browser-vault/authority";
import { prepareFriendTimeDays } from "../../health-time/friends";
import { assertHealthTimeEnabled } from "../../health-wins/flag";
import { getPrisma } from "../../prisma";
import { hostedOnboardingError, isHostedOnboardingError } from "../../hosted-onboarding/errors";
import { readProgressHealthSeries, type CompanionHealthSeries } from "../../device-sync/companion-numbers";
import { assertGameMemberAuthCurrentForRead, assertGameMemberAuthCurrentTx } from "../http/auth";
import { gameNotFound } from "../http/errors";
import { lockGamePair } from "../blocks";
import { FRIEND_WARM_BOARD_LIMIT, type Friends, type FriendsQuery, type SetSharingBody } from "./contract";
import { friendCohortIds, readFriendCohort } from "./friend-cohort";
import { friendMeasure, readFriendGameSeries, type FriendGameSeries } from "./friend-games";
import { readFriendHealthSeries } from "./friend-health";
import { readFriendRooms, shareWithFriends, type FriendRoom } from "./friend-sharing";
import { friendChallenge, friendDaily, friendPasses, friendSeriesPeriod, friendsView, type FriendSeries } from "./friends";
import { settleAwards } from "./awards";
import type { Candidate } from "./registry";
import { scheduleInference } from "./series";
import { friendExerciseIds, friendPills } from "./friend-pills";

export async function readProgressFriends(auth: HostedNativeMemberAuth, query: FriendsQuery, signal: AbortSignal, units: ClientUnits, timing = new ProgressReadTiming()) {
  try {
    const db = getPrisma(), memberId = auth.member.id;
    const metric = query.measure;
    if (metric === "time") assertHealthTimeEnabled(memberId);
    const health = metric === "steps" || metric === "sleep";
    const contextRead = timing.measure("cohort", () => readFriendCohort(memberId, health ? undefined : query.with)).then(cohort => {
      const ids = cohort.people.map(person => person.memberId);
      timing.counts.friends = ids.length - 1;
      assertSelectedFriend(query.with, ids);
      const today = toLocalDayKey(new Date(), cohort.timeZone);
      return { cohort, today, ...seriesScope(cohort.people, query, today, health) };
    });
    const gameRead = contextRead.then(({ players, period }) => timing.measure("gameSeries", () =>
      readFriendGameSeries(players.map(person => person.memberId), timing, { viewer: memberId, period }, signal)));
    if (metric === "time") {
      const prepare = contextRead.then(({ players, period, today }) => timing.measure("friendBoards", () =>
        prepareFriendTimeDays(auth, players.map(person => person.memberId), period ?? { to: today }, signal)));
      const [{ cohort, today, players }, games, disclose, profile] = await progressReads(
        contextRead, gameRead, prepare, readBoardProfile(memberId, timing),
      );
      // All names, catalog entries and receipts are ready. Only this snapshot releases the response.
      const { cohort: current, days } = await disclose();
      const { currentIds, common } = boardMembership(cohort, current, profile);
      const people = players.filter(person => currentIds.has(person.memberId))
        .map(person => ({ ...person, daily: days.get(person.memberId) ?? null }));
      const visibleIds = people.map(person => person.memberId);
      assertSelectedFriend(query.with, visibleIds);
      const pills = friendPills({ ...games, pending: games.pending.filter(task => currentIds.has(task.memberId)) }, memberId, visibleIds, metric);
      return friendsView({ ...common, pills, query, units, today, people, measure: friendMeasure(metric), challenge: null, shareAudience: [] });
    }
    // A ranking's own numbers need no friend identities. Drawers first admit their selected friend.
    const ownRead = health
      ? (query.with ? contextRead : Promise.resolve()).then(() => timing.measure("ownReplica",
        () => readProgressHealthSeries(auth, signal, [metric], { counts: timing.counts })))
      : Promise.resolve(null);
    const roomRead = contextRead.then(({ cohort }) => readFriendsHealth(auth, cohort, query, ownRead, signal, timing));
    const [{ cohort, today, players }, games, series] = await progressReads(contextRead, gameRead, roomRead, ownRead);
    const measure = friendMeasure(metric);
    // Recheck once after the private reads. A departure or block must remove the friend before rendering.
    const [current, profile] = await progressReads(
      timing.measure("cohort", () => friendCohortIds(memberId, db)), readBoardProfile(memberId, timing),
    );
    const { currentIds, common } = boardMembership(cohort, current, profile);
    const visiblePlayers = players.filter(person => currentIds.has(person.memberId));
    const exercisePeople = (id: string) => visiblePlayers.map(person => ({
      ...person, daily: friendDaily(games.amounts.get(person.memberId) ?? [], id),
    }));
    const people = health ? series.people.filter(person => currentIds.has(person.memberId)) : exercisePeople(metric);
    const visibleIds = visiblePlayers.map(person => person.memberId);
    const visiblePending = games.pending.filter(task => currentIds.has(task.memberId));
    const pills = friendPills({ ...games, pending: visiblePending }, memberId, visibleIds, query.measure);
    assertSelectedFriend(query.with, visibleIds);
    await timing.measure("auth", () => progressReads(
      assertGameMemberAuthCurrentForRead(auth, db),
      health ? assertBrowserVaultMemberAuthority({ memberId, prisma: db }) : undefined,
    ));
    signal.throwIfAborted();
    // Weekly exercise boards have identical read scope. Bound speculative rendering on larger cohorts.
    const warm = query.warm === "exercises" && query.range === "week" && !health && !query.with && people.length <= 32
      ? pills.filter(({ id }) => id !== metric && id !== "steps" && id !== "sleep" && id !== "time").slice(0, FRIEND_WARM_BOARD_LIMIT)
        .map(({ id }) => ({ measureId: id, people: exercisePeople(id) })) : [];
    if (people.length > 1 && !health && !games.windowed && visiblePending.length === 0 && pills.some(pill => pill.id === metric)) {
      after(async () => {
        try {
          await runWithFreshHostedDomainRootUnwrapCache(() =>
            settleFriendPasses(auth, people, [{ measureId: metric, people }, ...warm].flatMap(friendPasses)));
        } catch {
          console.error("PROGRESS_BACKGROUND_SETTLEMENT_FAILED");
        }
      });
    }
    scheduleFriendInference(auth, visiblePending);
    const shareAudience = sharingPreview(people, series.rooms.filter(room => currentIds.has(room.otherMemberId)), query.measure);
    return await timing.measure("render", () => {
      const boardInput = { ...common, pills, query, units, today };
      const challenge = (id: string) => friendChallenge(id, games.tasks.get(memberId)?.get(id)?.text);
      const board = friendsView({ ...boardInput, people, measure, shareAudience, challenge: challenge(metric) });
      if (warm.length) board.warmBoards = warm.map(({ measureId: id, people: daily }) => friendsView({
        ...boardInput, query: { ...query, measure: id }, measure: friendMeasure(id), people: daily, challenge: challenge(id), shareAudience: [],
      }));
      return board;
    });
  } catch (error) {
    signal.throwIfAborted();
    if (isHostedOnboardingError(error)) throw error;
    throw hostedOnboardingError({ code: "PROGRESS_FRIENDS_UNAVAILABLE", httpStatus: 503, retryable: true,
      message: "Friends progress is temporarily unavailable." });
  }
}

function readBoardProfile(memberId: string, timing: ProgressReadTiming) {
  return timing.measure("profile", () => getPrisma().gameProfile.findUnique({ where: { memberId }, select: { everyoneJoinedAt: true } }));
}

function boardMembership(cohort: Awaited<ReturnType<typeof readFriendCohort>>, current: Awaited<ReturnType<typeof friendCohortIds>>,
  profile: Awaited<ReturnType<typeof readBoardProfile>>) {
  return { currentIds: new Set(current.ids), common: { everyoneJoined: profile?.everyoneJoinedAt != null,
    departureNotice: cohort.departure?.nameEncrypted === current.departure?.nameEncrypted ? cohort.departureNotice : null } };
}

function seriesScope(people: FriendSeries[], query: FriendsQuery, today: string, health: boolean) {
  const players = !health && query.with ? people.filter(person => person.me || person.memberId === query.with) : people;
  const period = !health && query.range !== "all" ? friendSeriesPeriod(query, today) : null;
  return { players, period };
}

function assertSelectedFriend(selected: string | undefined, ids: readonly string[]) {
  if (selected && !ids.includes(selected)) throw gameNotFound();
}

async function readFriendsHealth(auth: HostedNativeMemberAuth, cohort: Awaited<ReturnType<typeof readFriendCohort>>,
  query: FriendsQuery, ownRead: Promise<CompanionHealthSeries | null>, signal: AbortSignal, timing: ProgressReadTiming) {
  const metric = query.measure;
  if (metric !== "steps" && metric !== "sleep") return { people: [], rooms: [] };
  const friendIds = cohort.people.filter(person => !person.me).map(person => person.memberId);
  const rooms = await timing.measure("rooms", () => readFriendRooms(auth.member.id, friendIds, metric));
  return readFriendHealthSeries({ auth, ownRead, people: cohort.people, rooms, with: query.with,
    metric, timeZone: cohort.timeZone, signal, timing });
}

/** All exercise pills share one cohort, one game-series read and one award commit. */
export async function settleProgressFriends(auth: HostedNativeMemberAuth) {
  const db = getPrisma(), memberId = auth.member.id;
  await assertGameMemberAuthCurrentTx(auth, db);
  const cohort = await readFriendCohort(memberId);
  const ids = cohort.people.map(person => person.memberId);
  if (!cohort.people.some(person => !person.me)) return;
  const games = await readFriendGameSeries(ids);
  const current = await friendCohortIds(memberId, db);
  const currentIds = new Set(current.ids);
  const people = cohort.people.filter(person => currentIds.has(person.memberId));
  const currentGames = { ...games, pending: games.pending.filter(task => currentIds.has(task.memberId)) };
  if (currentGames.pending.length === 0) await settleGameFriendAwards(auth, currentGames, people, friendExerciseIds(currentGames, memberId, current.ids));
  await assertGameMemberAuthCurrentTx(auth, db);
  scheduleFriendInference(auth, currentGames.pending.filter(task => task.memberId !== memberId));
}

async function settleGameFriendAwards(auth: HostedNativeMemberAuth, games: FriendGameSeries, people: FriendSeries[], measures: string[]) {
  const candidates = measures.flatMap(measureId => friendPasses({ measureId,
    people: people.map(person => ({ ...person, daily: friendDaily(games.amounts.get(person.memberId) ?? [], measureId) })),
  }));
  await settleFriendPasses(auth, people, candidates);
}

async function settleFriendPasses(auth: HostedNativeMemberAuth, people: FriendSeries[], candidates: Candidate[]) {
  const memberId = auth.member.id;
  await settleAwards(memberId, candidates, async tx => {
    await assertGameMemberAuthCurrentTx(auth, tx);
    for (const subject of [...new Set(candidates.map(candidate => candidate.subjectMemberId!))].sort()) await lockGamePair(tx, memberId, subject);
    const atCommit = await friendCohortIds(memberId, tx);
    if (people.some(person => !atCommit.ids.includes(person.memberId))) throw audienceChanged();
  });
}

function scheduleFriendInference(auth: HostedNativeMemberAuth, pending: FriendGameSeries["pending"]) {
  const memberId = auth.member.id;
  scheduleInference(pending, async tx => {
    await assertGameMemberAuthCurrentTx(auth, tx);
    const owners = [...new Set(pending.map(task => task.memberId))].sort();
    for (const owner of owners) if (owner !== memberId) await lockGamePair(tx, memberId, owner);
    const atCommit = await friendCohortIds(memberId, tx);
    if (owners.some(owner => !atCommit.ids.includes(owner))) throw audienceChanged();
  });
}

function sharingPreview(people: FriendSeries[], rooms: FriendRoom[], measure: string): Friends["shareAudience"] {
  if (measure !== "steps" && measure !== "sleep" || !rooms.some(room => !room.shared.includes(measure as "steps" | "sleep"))) return [];
  return sharingAudience(people, rooms);
}

function sharingAudience(people: FriendSeries[], rooms: FriendRoom[]): Friends["shareAudience"] {
  const byMember = new Map(rooms.map(room => [room.otherMemberId, room]));
  return people.flatMap(({ memberId, firstName, avatarUrl }) => {
    const room = byMember.get(memberId);
    return room ? [{ memberId, firstName, avatarUrl, sharingRevision: room.sharingRevision }] : [];
  });
}

export async function setProgressFriendSharing(auth: HostedNativeMemberAuth, body: SetSharingBody, signal: AbortSignal) {
  try {
    const cohort = await readFriendCohort(auth.member.id);
    const current = await friendCohortIds(auth.member.id, getPrisma());
    const currentIds = new Set(current.ids);
    const people = cohort.people.filter(person => currentIds.has(person.memberId));
    const rooms = await readFriendRooms(auth.member.id, people.filter(person => !person.me).map(person => person.memberId));
    const audience = sharingAudience(people, rooms);
    await assertGameMemberAuthCurrentTx(auth, getPrisma());
    return await shareWithFriends({ auth, body, rooms, audience, signal });
  } catch (error) {
    if (isHostedOnboardingError(error)) throw error;
    throw hostedOnboardingError({ code: "PROGRESS_SHARING_UNAVAILABLE", httpStatus: 503, retryable: true,
      message: "Sharing is temporarily unavailable." });
  }
}

function audienceChanged() {
  return hostedOnboardingError({ code: "PROGRESS_FRIENDS_CHANGED", httpStatus: 409, message: "Your friends changed. Reload Progress." });
}
