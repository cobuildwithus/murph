import "server-only";

import type { Prisma } from "@prisma/client";
import { prepareApplePushProviderToken, sendApplePush, type ApplePushRequest } from "../apple-push/send";
import { forgetCompanionPushRoute } from "../companion/push-route";
import { getPrisma } from "../prisma";
import { sha256Hex } from "../primitives";
import { gameLocalDate } from "./time";

/** Post alerts use the recipient's real game day, including the older unsuffixed receipt. */
export function gamePostReceiptKeys(gameId: string, recipient: { memberId: string; timeZone: string }, now: Date) {
  const day = gameLocalDate(now, recipient.timeZone);
  const legacy = `game-post:${sha256Hex(JSON.stringify([gameId, recipient.memberId, day]))}`;
  return { day, keys: { legacy, first: `${legacy}:first`, completion: `${legacy}:completion` } };
}

export function readGamePushRoutes(db: { companionPushRoute: Pick<Prisma.TransactionClient["companionPushRoute"], "findMany"> }, members: string[], reminders = false) {
  return db.companionPushRoute.findMany({
    where: { userId: { in: members }, alertsAllowed: true, gameSessionId: { not: null }, member: { suspendedAt: null }, ...(reminders ? { gameReminders: true } : {}) },
    select: { userId: true, environment: true, token: true, topic: true, gameSessionId: true },
  });
}

/** One best-effort attempt; each notification owner supplies its current subject authority. */
export async function deliverGamePush(notification: { memberId: string; sessionId: string; request: ApplePushRequest; requireGameReminders?: true }, stillValid: () => Promise<boolean>): Promise<string> {
  try {
    if (notification.request.expiresAt.getTime() <= Date.now()) return "superseded";
    const providerToken = await prepareApplePushProviderToken();
    if (!providerToken) return "failed";
    if (notification.request.expiresAt.getTime() <= Date.now() || !await stillValid()) return "superseded";
    // Last, so a route replaced or signed out during the content recheck gets nothing.
    const owners = await getPrisma().companionPushRoute.findMany({
      where: {
        ...notification.request.target,
        OR: [
          { userId: { not: notification.memberId } },
          { userId: notification.memberId, alertsAllowed: true, gameSessionId: notification.sessionId,
            ...(notification.requireGameReminders ? { gameReminders: true } : {}),
            member: { suspendedAt: null, authRecords: { some: { model: "session", id: notification.sessionId, expiresAt: { gt: new Date() } } } } },
        ],
      },
      take: 2,
      select: { userId: true },
    });
    if (owners.length !== 1 || owners[0]?.userId !== notification.memberId || notification.request.expiresAt.getTime() <= Date.now()) return "superseded";
    const outcome = await sendApplePush(notification.request, { providerToken });
    if (outcome === "unregistered") await forgetCompanionPushRoute(notification.memberId, notification.request.target);
    return outcome;
  } catch { return "failed"; }
}
