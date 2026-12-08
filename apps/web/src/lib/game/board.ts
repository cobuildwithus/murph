import "server-only";
import { after } from "next/server";
import { Prisma } from "@prisma/client";
import { formatTimeZoneDateTimeParts } from "@murphai/contracts";
import { buildHostedVaultShareProjectionScopeKey } from "@murphai/hosted-execution/vault-share";
import { hostedVaultShareRevocation } from "../hosted-vault-share/share-grant-store";
import { getPrisma } from "../prisma";
import { lastSettledStepDay } from "../settled-step-day";
import { HOSTED_ONBOARDING_TRANSACTION_OPTIONS } from "../hosted-onboarding/shared";
import { hostedOnboardingError, isHostedOnboardingError } from "../hosted-onboarding/errors";
import { readHostedThreadRouteByThreadIdentity } from "../hosted-routing/thread-route-store";
import { HOSTED_GROUP_BOARD_SCOPES } from "../hosted-groups/board-scopes";
import { lockHostedGroupRow, readHostedGroupBoardData, saveHostedGroupBoardSharingTx } from "../hosted-groups/group-store";
import { finishHostedGroupJoin } from "../hosted-groups/join-post-commit";
import { gameOnWhere } from "./access";
import { areGamePlayersBlocked, lockGamePair } from "./blocks";
import { gameChatContextCurrent, readGameChatAudience, readGameChatAudienceRefusal } from "./chat-membership";
import { verifiedGameContactKeys } from "./audience";
import { gameNotFound } from "./http/errors";
import { BOARD_METRICS, boardCrowns, boardNumber, type BoardMetric, type BoardPerson, type PairBoard } from "./board-numbers";
import { pairBoardStreak } from "./board-streak";
import { parseStoredTerms, type RuleState } from "./rules";
import { addDays } from "./time";

const BOARD_GAME_LIMIT = 100;
const BOARD_ENTRY_LIMIT = 5_000;
type Db = Prisma.TransactionClient;
export function isGameBoardEnabled(): boolean { return process.env.MURPH_GAME_BOARD_ENABLED !== "false"; }

function pairWhere(viewerId: string, otherId: string): Prisma.GameWhereInput {
  return { AND: [gameOnWhere(), { maxPlayers: 2, status: { in: ["live", "settled"] },
    players: { every: { memberId: { in: [viewerId, otherId] }, leftAt: null } } },
  { players: { some: { memberId: viewerId, leftAt: null } } },
  { players: { some: { memberId: otherId, leftAt: null } } }] };
}

async function resolvePairBoard(db: Db, viewerId: string, otherId: string) {
  if (viewerId === otherId || await areGamePlayersBlocked(db, viewerId, otherId)) throw gameNotFound();
  // The most recent pair game played in a chat decides the board; an unbound newer game doesn't hide it.
  const game = await db.game.findFirst({ where: { AND: [pairWhere(viewerId, otherId), { chatContainerMemberId: { not: null } }] },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    select: { id: true, chatContainerMemberId: true, players: {
      where: { memberId: viewerId }, take: 1, select: { timeZone: true } } } });
  if (!game?.chatContainerMemberId) {
    if (!await db.game.findFirst({ where: pairWhere(viewerId, otherId), select: { id: true } })) throw gameNotFound();
    return null;
  }
  const group = await db.hostedGroup.findUnique({ where: { runtimeMemberId: game.chatContainerMemberId }, select: { id: true } });
  return group ? { gameId: game.id, groupId: group.id, runtimeMemberId: game.chatContainerMemberId,
    timeZone: game.players[0]?.timeZone ?? "UTC" } : null;
}

async function boardGameFacts(db: Db, viewerId: string, otherId: string, room: string, clock: Date) {
  const where = { ...pairWhere(viewerId, otherId), chatContainerMemberId: room };
  // Independent uncapped minimum: activation time and capped history are not Day 1.
  const first = await db.gamePlayer.findFirst({ where: { memberId: viewerId, dayOne: { not: null }, game: where },
    orderBy: [{ dayOne: "asc" }, { gameId: "asc" }], select: { dayOne: true } });
  if (!first?.dayOne) return null;
  const rows = await db.game.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: BOARD_GAME_LIMIT + 1,
    select: { id: true, status: true, terms: true, lengthDays: true, createdBy: true, startsOn: true,
      settledAt: true, devClockOffsetMs: true, players: { take: 2, select: { memberId: true, seat: true, timeZone: true, dayOne: true, joinedAt: true, leftAt: true } } } });
  const streaks = new Map<string, number | null>([[viewerId, null], [otherId, null]]);
  if (rows.length <= BOARD_GAME_LIMIT) {
    const entries = await db.gameEntry.findMany({ where: { gameId: { in: rows.map(row => row.id) }, attempt: { gt: 0 }, withdrawnAt: null },
      take: BOARD_ENTRY_LIMIT + 1,
      select: { id: true, gameId: true, memberId: true, dayIndex: true, attempt: true, incomplete: true, withdrawnAt: true, receivedAt: true } });
    if (entries.length > BOARD_ENTRY_LIMIT) return { firstGameOn: first.dayOne.toISOString().slice(0, 10), streaks };
    const states = rows.map(row => {
      const state: RuleState = { game: { id: row.id, createdBy: row.createdBy, seats: 2, status: row.status === "settled" ? "settled" : "live",
        lengthDays: row.lengthDays, terms: parseStoredTerms(row.terms), startsOn: row.startsOn?.toISOString().slice(0, 10) ?? null, inviteExpiresAt: null },
      players: row.players.flatMap(player => player.memberId && player.timeZone ? [{ ...player, memberId: player.memberId,
        timeZone: player.timeZone, dayOne: player.dayOne?.toISOString().slice(0, 10) ?? null }] : []),
      entries: entries.filter(entry => entry.gameId === row.id).map(entry => ({ ...entry, kind: "words", mediaKeys: [], blurHash: null })) };
      return { state, settledAt: row.settledAt ? new Date(row.settledAt.getTime() + Number(row.devClockOffsetMs ?? 0)) : null, now: new Date(clock.getTime() + Number(row.devClockOffsetMs ?? 0)) };
    });
    for (const id of [viewerId, otherId]) streaks.set(id, pairBoardStreak(states, id));
  }
  return { firstGameOn: first.dayOne.toISOString().slice(0, 10), streaks };
}

export async function readPairBoard(viewerId: string, otherId: string): Promise<PairBoard | null> {
  const prepared = await prepareProfilePairBoard(viewerId, otherId, false);
  return (await prepared?.read())?.board ?? null;
}

export async function prepareProfilePairBoard(viewerId: string, otherId: string, includeSleepTimes: boolean) {
  if (!isGameBoardEnabled()) return null;
  const db = getPrisma();
  const binding = await resolvePairBoard(db, viewerId, otherId);
  if (!binding) return null;
  const now = new Date();
  const facts = await boardGameFacts(db, viewerId, otherId, binding.runtimeMemberId, now);
  if (!facts) return null;
  const shared = await readHostedGroupBoardData({ ...binding, viewerId, otherId, now, prisma: db, ...(includeSleepTimes && { includeSleepTimes }) });
  if (!shared) return null;
  const through = formatTimeZoneDateTimeParts(now, binding.timeZone).dayKey;
  const window = { from: addDays(through, -89), through };
  const stepsWindow = { ...window, through: lastSettledStepDay(now, binding.timeZone) };
  const present = (data: NonNullable<Awaited<ReturnType<typeof shared.atDisclosure>>>) => {
    const people: BoardPerson[] = data.people.map(person => {
      const number = (index: number) => boardNumber(BOARD_METRICS[index], person.projections[index],
        BOARD_METRICS[index] === "steps" ? stepsWindow : window, facts.firstGameOn);
      return { memberId: person.memberId, me: person.memberId === viewerId, member: person.member,
        ...(person.memberId !== viewerId && person.demographics ? { demographics: person.demographics } : {}),
        inARow: facts.streaks.get(person.memberId) ?? null,
        numbers: { restingHeartRate: number(0), sleep: number(1), steps: number(2), vo2Max: number(3) } };
    });
    const board: PairBoard = { groupId: binding.groupId, membershipId: data.membershipId, sharingRevision: data.sharingRevision, firstGameOn: facts.firstGameOn, window,
      myShares: BOARD_METRICS.filter((_, index) => data.myScopes.includes(buildHostedVaultShareProjectionScopeKey(HOSTED_GROUP_BOARD_SCOPES[index]))),
      people, crowns: boardCrowns(people) };
    return { board, sleepTimes: data.people.find(p => p.memberId === otherId)?.sleepTimes };
  };
  return { read: async () => {
    const current = await resolvePairBoard(db, viewerId, otherId);
    if (!current || current.groupId !== binding.groupId || current.runtimeMemberId !== binding.runtimeMemberId) return null;
    return present(shared);
  }, atDisclosure: async (tx: Db) => {
    const room = await resolvePairBoard(tx, viewerId, otherId).catch(error => {
      if (isHostedOnboardingError(error) && error.code === "GAME_NOT_FOUND") return null;
      throw error;
    });
    if (room?.groupId !== binding.groupId || room.runtimeMemberId !== binding.runtimeMemberId) return null;
    const data = await shared.atDisclosure(tx);
    return data && present(data);
  } };
}

// Earlier versions of Friends granted Steps/Sleep in every eligible room for a person.
async function revokeEarlierPairShares(tx: Db, viewerId: string, otherId: string, currentRoom: string,
  selected: readonly BoardMetric[], now: Date) {
  const withdrawn = BOARD_METRICS.flatMap((metric, index) =>
    (metric === "steps" || metric === "sleep") && !selected.includes(metric) ? [HOSTED_GROUP_BOARD_SCOPES[index]] : []);
  if (!withdrawn.length) return;
  const pair = [viewerId, otherId];
  await tx.hostedVaultShare.updateMany({
    where: {
      grantorMemberId: viewerId, status: "granted", destinationMemberId: { not: currentRoom },
      projectionScopeKey: { in: withdrawn.map(buildHostedVaultShareProjectionScopeKey) },
      destination: {
        chatHostedGames: { some: pairWhere(viewerId, otherId) },
        hostedGroupRuntime: { members: { every: { memberId: { in: pair } } } },
        threadContainer: {
          AND: pair.map(participantMemberId => ({ participants: { some: { participantMemberId, removedAt: null } } })),
          participants: { none: { removedAt: null, participantMemberId: { notIn: pair } } },
        },
      },
    },
    data: hostedVaultShareRevocation(now),
  });
}

export async function savePairBoardSharing(viewerId: string, otherId: string, input: {
  expectedMembershipId: string | null; expectedSharingRevision?: string; numbers: readonly BoardMetric[];
  beforeMutationTx: (tx: Prisma.TransactionClient) => Promise<void>;
}): Promise<PairBoard | null> {
  if (!isGameBoardEnabled()) throw gameNotFound();
  const db = getPrisma();
  const binding = await resolvePairBoard(db, viewerId, otherId);
  if (!binding) throw gameNotFound();
  // Only first enrollment needs provider audience evidence. Existing members
  // retain the same self-service sharing authority as the join page.
  const audience = input.expectedMembershipId === null
    ? await readGameChatAudience(binding.runtimeMemberId).catch((error: unknown) => {
      const refusal = readGameChatAudienceRefusal(error);
      if (refusal && refusal !== "line_unavailable") throw gameNotFound();
      throw error;
    }) : null;
  let result;
  try {
    result = await db.$transaction(async tx => {
      // Match account deletion and group admission: group, then member, then game.
      await lockHostedGroupRow(tx, binding.groupId);
      await input.beforeMutationTx(tx);
      await lockGamePair(tx, viewerId, otherId);
      await tx.$executeRaw`SELECT id FROM game WHERE id = ${binding.gameId} FOR UPDATE`;
      const current = await resolvePairBoard(tx, viewerId, otherId);
      if (!current || current.gameId !== binding.gameId || current.groupId !== binding.groupId || current.runtimeMemberId !== binding.runtimeMemberId) throw gameNotFound();
      if (audience) {
        const row = await tx.game.findUnique({ where: { id: binding.gameId },
          select: { maxPlayers: true, audienceKey: true, chatContainerMemberId: true, status: true, previousGameId: true, createdBy: true, invitees: { take: 2, select: { memberId: true, recipientLookupKey: true } }, players: { take: 2, select: { memberId: true, leftAt: true, seat: true } } } });
        const route = await readHostedThreadRouteByThreadIdentity({ channel: "linq", threadId: audience.threadId, prisma: tx });
        if (!row || route?.containerMemberId !== binding.runtimeMemberId || !await gameChatContextCurrent(row, {
          chatContainerMemberId: binding.runtimeMemberId, chatPlayerMemberIds: audience.memberIds, chatAudience: audience,
        }, tx)) throw gameNotFound();
        for (const memberId of [viewerId, otherId]) {
          if (!(await verifiedGameContactKeys(tx, memberId, audience.contacts)).length) throw gameNotFound();
        }
      }
      const now = new Date();
      const result = await saveHostedGroupBoardSharingTx({ ...binding, memberId: viewerId, expectedMembershipId: input.expectedMembershipId,
        expectedSharingRevision: input.expectedSharingRevision,
        selectedVaultShareProjectionScopes: HOSTED_GROUP_BOARD_SCOPES.filter((_, index) => input.numbers.includes(BOARD_METRICS[index])), now, tx });
      await revokeEarlierPairShares(tx, viewerId, otherId, binding.runtimeMemberId, input.numbers, now);
      return result;
    }, HOSTED_ONBOARDING_TRANSACTION_OPTIONS);
  } catch (error) {
    if (isHostedOnboardingError(error) && error.code === "HOSTED_GROUP_MEMBERSHIP_CHANGED") {
      throw hostedOnboardingError({ code: "MEMBERSHIP_CHANGED", httpStatus: 409, message: "Your group membership changed. Reload and try again." });
    }
    throw error;
  }
  after(async () => { await finishHostedGroupJoin({ result, memberId: viewerId, prisma: db }); });
  return readPairBoard(viewerId, otherId);
}
