import "server-only";
import * as z from "@murphai/contracts/zod-runtime";
import type { CompanionPushRoute, Prisma } from "@prisma/client";

import { APPLE_PUSH_TOPICS, type ApplePushTarget } from "../apple-push/send";
import { assertHostedNativeMemberAuthCurrentTx, type HostedNativeMemberAuth } from "../better-auth/native-auth";
import { getPrisma } from "../prisma";
import { requirePersonalMember } from "./member-access";

// The route is only an address for waking one companion installation. Features
// that use it own their own enrollment and decide when a wake is warranted.
export const companionPushRouteRegistrationSchema = z.object({
  alertsAllowed: z.boolean(),
  environment: z.enum(["development", "production"]),
  installationId: z.string().uuid(),
  // The phone's "Reopen reminders" switch. Builds that predate it send nothing, which reads as on.
  reopenReminders: z.boolean().optional(),
  token: z.string().regex(/^[a-f0-9]{64,200}$/u),
  topic: z.enum(APPLE_PUSH_TOPICS),
}).strict();
export type CompanionPushRouteRegistration = z.infer<typeof companionPushRouteRegistrationSchema>;

export const companionPushRouteDeletionSchema = z.object({ installationId: z.string().uuid() }).strict();

const transactionOptions = { maxWait: 5_000, timeout: 5_000 };

export function matchesApplePushTarget(route: Pick<CompanionPushRoute, keyof ApplePushTarget>, target: ApplePushTarget): boolean {
  return route.environment === target.environment && route.topic === target.topic && route.token === target.token;
}

export async function registerCompanionPushRoute(auth: HostedNativeMemberAuth, registration: CompanionPushRouteRegistration): Promise<void> {
  const memberId = auth.member.id;
  await getPrisma().$transaction(async (tx) => {
    await assertHostedNativeMemberAuthCurrentTx(auth, tx);
    await requirePersonalMember(tx, memberId);
    await registerCompanionPushRouteTx(tx, memberId, registration);
  }, transactionOptions);
}

/** Called after the registering session has been verified in this transaction. */
export async function registerCompanionPushRouteTx(
  tx: Prisma.TransactionClient,
  memberId: string,
  registration: CompanionPushRouteRegistration,
  game?: { gameSessionId: string; gameReminders: boolean },
): Promise<void> {
  const { environment, topic, token } = registration;
  const address = JSON.stringify([environment, topic, token]);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('companion-push-address'), hashtext(${address}))`;
  await tx.companionPushRoute.deleteMany({ where: { environment, topic, token, userId: { not: memberId } } });

  // An enabled game registration supplies its whole enrollment. Other writes
  // must check the existing installation before preserving or replacing it.
  const current = game && registration.alertsAllowed
    ? null
    : await tx.companionPushRoute.findUnique({ where: { userId: memberId } });
  if (!registration.alertsAllowed && current?.alertsAllowed && current.installationId !== registration.installationId) return;

  // Only a wearable update for the same installation and address can inherit
  // game enrollment or a reopen preference omitted by an older build.
  const prior = !game && current?.installationId === registration.installationId && matchesApplePushTarget(current, registration)
    ? current
    : { gameSessionId: null, gameReminders: false, reopenReminders: null };
  const { gameSessionId, gameReminders } = game ?? prior;
  const data = {
    ...registration,
    gameSessionId,
    gameReminders,
    reopenReminders: registration.reopenReminders ?? prior.reopenReminders,
    updatedAt: new Date(),
  };
  await tx.companionPushRoute.upsert({
    where: { userId: memberId },
    create: { userId: memberId, ...data },
    update: data,
  });
}

// Deletion reduces authority, so it needs only the authenticated member and
// must keep working after access or consent ends.
export async function deleteCompanionPushRoute(memberId: string, installationId: string): Promise<void> {
  await getPrisma().companionPushRoute.deleteMany({ where: { installationId, userId: memberId } });
}

export async function readCompanionPushRoute(
  memberId: string,
  installationId: string,
): Promise<{ alertsAllowed: boolean; target: ApplePushTarget } | null> {
  const route = await getPrisma().companionPushRoute.findUnique({ where: { userId: memberId } });
  if (!route || route.installationId !== installationId) return null;
  const parsed = companionPushRouteRegistrationSchema.pick({ environment: true, token: true, topic: true })
    .safeParse({ environment: route.environment, token: route.token, topic: route.topic });
  return parsed.success ? { alertsAllowed: route.alertsAllowed, target: parsed.data } : null;
}

// A refusal for one APNs destination does not apply to another topic or environment.
export async function forgetCompanionPushRoute(memberId: string, { environment, topic, token }: ApplePushTarget): Promise<void> {
  await getPrisma().companionPushRoute.deleteMany({ where: { environment, topic, token, userId: memberId } });
}
