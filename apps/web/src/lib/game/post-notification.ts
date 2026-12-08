import "server-only";

import type { Prisma } from "@prisma/client";
import { after } from "next/server";
import { type ApplePushRequest } from "../apple-push/send";
import { companionPushRouteRegistrationSchema } from "../companion/push-route";
import { sha256Hex } from "../primitives";
import { getPrisma } from "../prisma";
import { isGameEnabled } from "./access";
import { dayIndexAt, eligibleFromDay, hasUnlockedDay, indexGameEntries, isScheduledDay, liveEntry, parseStoredTerms, type RuleState } from "./rules";
import { addDays, dayStartInstant, gameLocalDate } from "./time";

import { deliverGamePush, gamePostReceiptKeys, readGamePushRoutes } from "./push-delivery";
import { readPushName } from "./viewer-names";

type Slot = "first" | "completion";
interface PostCopy { pair: boolean; unlocked: boolean; photo: boolean }
interface ClaimedPostNotification {
  claims: { commandKey: string; slot: Slot }[];
  gameId: string;
  actor: string;
  entryId: string;
  dayIndex: number;
  memberId: string;
  sessionId: string;
  day: string;
  completion: boolean;
  everyone: boolean;
  copy: PostCopy;
  request: ApplePushRequest;
}

type NotificationTx = {
  companionPushRoute: Pick<Prisma.TransactionClient["companionPushRoute"], "findMany">;
  gameEvent: Pick<Prisma.TransactionClient["gameEvent"], "findMany" | "createManyAndReturn">;
  gameBlock: Pick<Prisma.TransactionClient["gameBlock"], "findMany">;
};

/** Progress includes the newly inserted post. A hidden peer can never trigger completion wording. */
function milestone(state: RuleState, recipient: string, actor: string, dayIndex: number, hidden: ReadonlySet<string>) {
  const entries = indexGameEntries(state.entries);
  const eligible = state.players.filter(player => !player.leftAt && dayIndex >= eligibleFromDay(state, player));
  const peers = eligible.filter(player => player.memberId !== recipient);
  const actorPosted = peers.some(player => player.memberId === actor) && !hidden.has(actor) && !!liveEntry(entries, actor, dayIndex);
  return {
    first: actorPosted,
    completion: actorPosted && peers.every(player => !hidden.has(player.memberId) && !!liveEntry(entries, player.memberId, dayIndex)),
    everyone: !!liveEntry(entries, recipient, dayIndex),
  };
}

/** Existing GameEvent keys own both slots; caller holds the game lock. No provider work here. */
export async function claimGamePostNotification(tx: NotificationTx, input: {
  state: RuleState; actor: string; clock: Date; entryId: string; dayIndex: number;
}): Promise<ClaimedPostNotification[]> {
  const { state, actor, clock, dayIndex } = input;
  if (state.game.status !== "live" || !isGameEnabled() || !isScheduledDay(state, dayIndex)) return [];
  const candidate = state.entries.find(entry => entry.id === input.entryId);
  if (!candidate || candidate.memberId !== actor || candidate.attempt !== 1 || candidate.withdrawnAt || candidate.kind === "excuse") return [];
  const recipients = state.players.filter(player => player.memberId !== actor && !player.leftAt && dayIndex >= eligibleFromDay(state, player));
  if (!recipients.length) return [];
  const ids = state.players.map(player => player.memberId);
  const routes = await readGamePushRoutes(tx, recipients.map(player => player.memberId));
  const blocks = await tx.gameBlock.findMany({ where: { blockerMemberId: { in: ids }, blockedMemberId: { in: ids } }, select: { blockerMemberId: true, blockedMemberId: true } });
  const pending = recipients.flatMap(recipient => {
    const route = routes.find(route => route.userId === recipient.memberId);
    const target = companionPushRouteRegistrationSchema.pick({ environment: true, token: true, topic: true }).safeParse(route ? { environment: route.environment, token: route.token, topic: route.topic } : null);
    if (!route?.gameSessionId || !target.success) return [];
    const hidden = new Set(blocks.flatMap(block => block.blockerMemberId === recipient.memberId ? [block.blockedMemberId] : block.blockedMemberId === recipient.memberId ? [block.blockerMemberId] : []));
    const progress = milestone(state, recipient.memberId, actor, dayIndex, hidden);
    if (!progress.first) return [];
    // Real 03:00-to-03:00 day, independent of offline capture and dev clock offsets.
    return [{ recipient, route, target: target.data, progress, ...gamePostReceiptKeys(state.game.id, recipient, clock) }];
  });
  if (!pending.length) return [];
  const previous = await tx.gameEvent.findMany({ where: { commandKey: { in: pending.flatMap(item => Object.values(item.keys)) } }, select: { commandKey: true } });
  const consumed = new Set(previous.map(event => event.commandKey));
  const notifications: ClaimedPostNotification[] = [];
  for (const item of pending) {
    if (consumed.has(item.keys.legacy)) continue; // Legacy daily receipt consumes both slots.
    const claims = (["first", "completion"] as const).filter(slot => item.progress[slot] && !consumed.has(item.keys[slot]))
      .map(slot => ({ slot, commandKey: item.keys[slot] }));
    if (!claims.length) continue;
    const completion = claims.some(claim => claim.slot === "completion");
    const wording = { completion, everyone: item.progress.everyone, copy: { pair: state.game.seats === 2,
      unlocked: hasUnlockedDay(state.entries, item.recipient.memberId, dayIndex), photo: candidate.kind === "photo" } };
    notifications.push({ claims, gameId: state.game.id, actor, entryId: input.entryId, dayIndex,
      memberId: item.recipient.memberId, sessionId: item.route.gameSessionId!, day: item.day, ...wording,
      request: {
        collapseId: sha256Hex(claims[claims.length - 1]!.commandKey), data: { gameId: state.game.id, notification: "game_post" },
        expiresAt: dayStartInstant(addDays(item.day, 1), item.recipient.timeZone),
        message: postMessage(wording, null),
        target: item.target,
      },
    });
  }
  if (!notifications.length) return [];
  const inserted = await tx.gameEvent.createManyAndReturn({ skipDuplicates: true, select: { commandKey: true },
    data: notifications.flatMap(n => n.claims.map(claim => ({
      gameId: n.gameId, actor: "system", type: "post_notification", commandKey: claim.commandKey,
      payload: { v: 2, recipientMemberId: n.memberId, day: n.day, slot: claim.slot, outcome: "claimed" },
    }))),
  });
  const claimed = new Set(inserted.map(row => row.commandKey));
  return notifications.filter(n => n.claims.every(claim => claimed.has(claim.commandKey)));
}

/** One recipient's push, naming the poster as the recipient knows them but never the content.
 * A pair's first poster gets theirs developing on Home the first time they look, so the push says so. */
function postMessage({ copy, completion, everyone: recipientPosted }: Pick<ClaimedPostNotification, "copy" | "completion" | "everyone">, name: string | null) {
  if (copy.pair && copy.unlocked) return { kind: "alert", title: `${name ? `${name}'s` : "They're"} in too.`, body: "Theirs develops when you open it." } as const;
  const everyone = !copy.pair && completion ? recipientPosted ? "Everyone's in." : "Everyone's in but you." : null;
  if (!name) {
    return { kind: "alert", title: "New game check-in",
      body: everyone ?? (copy.unlocked ? "There's a new post in your game. Take a look." : "Someone posted. Share yours to see it.") } as const;
  }
  return { kind: "alert", title: `${name} ${copy.photo ? "posted a photo" : "checked in"}.`,
    body: everyone ?? (copy.unlocked ? "Take a look." : "Share yours to see it.") } as const;
}

/** A push never holds up the committed post's HTTP answer. */
export function sendGamePostNotificationAfterResponse(notifications: readonly ClaimedPostNotification[]): void {
  if (!notifications.length) return;
  const task = async () => { for (const notification of notifications) await deliverGamePostNotification(notification); };
  try { after(task); } catch { void task(); }
}

/** Best effort, one attempt. A stale or ambiguous send never releases its claims. */
export async function deliverGamePostNotification(notification: ClaimedPostNotification): Promise<void> {
  const outcome = await deliverGamePush(notification, async () => {
    if (!await stillValid(notification)) return false;
    notification.request.message = postMessage(notification, await readPushName(notification.memberId, notification.actor));
    return true;
  });
  try {
    for (const claim of notification.claims) await getPrisma().gameEvent.updateMany({ where: { commandKey: claim.commandKey },
      data: { payload: { v: 2, recipientMemberId: notification.memberId, day: notification.day, slot: claim.slot, outcome } } });
  } catch { /* A remaining claimed receipt still prevents replay. */ }
}

async function stillValid(notification: ClaimedPostNotification): Promise<boolean> {
  const db = getPrisma();
  const row = await db.game.findUnique({ where: { id: notification.gameId }, include: {
    players: { include: { entries: { where: { dayIndex: notification.dayIndex }, select: {
      id: true, memberId: true, dayIndex: true, attempt: true, withdrawnAt: true, receivedAt: true,
    } } } },
  } });
  if (!row || (row.status !== "live" && row.status !== "settled") || !isGameEnabled()) return false;
  const recipient = row.players.find(player => player.memberId === notification.memberId && !player.leftAt);
  if (!recipient?.timeZone || gameLocalDate(new Date(), recipient.timeZone) !== notification.day) return false;
  const entries = row.players.flatMap(player => player.entries);
  const candidate = entries.find(entry => entry.id === notification.entryId && !entry.withdrawnAt);
  if (!candidate || candidate.memberId !== notification.actor) return false;
  if (await db.gameReport.findFirst({ where: { reporterMemberId: notification.memberId, entryId: notification.entryId }, select: { id: true } })) return false;
  const blocks = await db.gameBlock.findMany({ where: { OR: [{ blockerMemberId: notification.memberId, blockedMemberId: { in: row.players.flatMap(player => player.memberId ?? []) } }, { blockedMemberId: notification.memberId, blockerMemberId: { in: row.players.flatMap(player => player.memberId ?? []) } }] }, select: { blockerMemberId: true, blockedMemberId: true } });
  const hidden = new Set(blocks.map(block => block.blockerMemberId === notification.memberId ? block.blockedMemberId : block.blockerMemberId));
  // Reuse the canonical row conversion and milestone policy; no decrypted content is loaded.
  const state: RuleState = { game: { id: row.id, seats: row.maxPlayers, status: row.status, createdBy: row.createdBy, lengthDays: row.lengthDays,
    startsOn: row.startsOn?.toISOString().slice(0, 10) ?? null, inviteExpiresAt: row.inviteExpiresAt, terms: parseStoredTerms(row.terms) },
    players: row.players.flatMap(player => player.memberId && player.timeZone ? [{ ...player, memberId: player.memberId, timeZone: player.timeZone, dayOne: player.dayOne?.toISOString().slice(0, 10) ?? null }] : []),
    entries: entries.map(entry => ({ ...entry, kind: entry.attempt === 0 ? "excuse" : "photo", mediaKeys: [], blurHash: null })),
  };
  const effectiveNow = new Date(Date.now() + Number(row.devClockOffsetMs));
  if (row.maxPlayers === 10 && dayIndexAt(state.players.find(player => player.memberId === notification.memberId)!, effectiveNow) !== notification.dayIndex) return false;
  const progress = milestone(state, notification.memberId, notification.actor, notification.dayIndex, hidden);
  return progress.first && (!notification.completion || progress.completion && (row.maxPlayers === 2 || progress.everyone === notification.everyone));
}
