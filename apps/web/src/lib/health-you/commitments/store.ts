import "server-only";
import { randomUUID } from "node:crypto";
import { resolveFloatingIsoTimestampInTimeZone, toLocalDayKey } from "@murphai/contracts";
import { Prisma } from "@prisma/client";
import type { HostedNativeMemberAuth } from "../../better-auth/native-auth";
import { assertBrowserVaultMemberAuthority } from "../../browser-vault/authority";
import { assertGameMemberAuthCurrentTx } from "../../game/http/auth";
import { gameNotFound } from "../../game/http/errors";
import { sealHealthTexts } from "../../health-wins/crypto";
import { healthIdeaLookupKeys } from "../../hosted-onboarding/contact-privacy-core";
import { hostedOnboardingError } from "../../hosted-onboarding/errors";
import { settleHealthReads } from "../../health-wins/input-authority";
import { getPrisma } from "../../prisma";
import type { Reminders } from "../contract";
import { distance, offset } from "../engine/model";
import { easier, FINISHED_DAYS, idea, ideaKeys, mondayOf, type Facts, type IdeaKey, type Spec } from "./catalog";
import type { Commitment } from "./page";
import { binding, day, dbDate, openSpecs } from "./sealed";

/** Enough to try a few at once without the page becoming a to-do list. */
const MAX_ACTIVE = 6;
const SNOOZE_DAYS = 14;

function conflict(message: string) {
  return hostedOnboardingError({ code: "HEALTH_COMMITMENT_CONFLICT", httpStatus: 409, message });
}

export function goalDay(now: Date, profileZone?: string | null) {
  return toLocalDayKey(now, profileZone ?? "UTC");
}

export async function memberToday(memberId: string, now = new Date()) {
  const profile = await getPrisma().gameProfile.findUnique({ where: { memberId }, select: { timeZone: true } });
  const timeZone = profile?.timeZone ?? "UTC";
  return { timeZone, today: goalDay(now, timeZone) };
}

export function activeOn(today: string): Prisma.HealthCommitmentWhereInput {
  return { stoppedAt: null, OR: [{ endsOn: null }, { endsOn: { gte: dbDate(today) } }] };
}

type Row = Awaited<ReturnType<typeof commitmentRowsSince>>[number];
function commitmentRowsSince(memberId: string, today: string, since: string, id?: string) {
  return getPrisma().healthCommitment.findMany({
    where: { memberId, id, ...activeOn(since) },
    orderBy: { createdAt: "asc" },
    include: { days: { where: { date: { gte: dbDate(offset(today, -182)) } }, select: { date: true } } },
  });
}

function commitment(row: Row, spec: Spec): Commitment {
  return {
    id: row.id, spec, endsOn: row.endsOn && day(row.endsOn), startedOn: day(row.startedOn), pausedUntil: row.pausedUntil ? day(row.pausedUntil) : null,
    taps: new Set(row.days.map((d) => day(d.date))),
  };
}

/** Everything the Health page needs about commitments, read live so a change shows at once. */
export async function readCommitments(memberId: string, today: string, signal: AbortSignal, includeFinished = false) {
  const db = getPrisma();
  const [rows, snoozes, reminder] = await settleHealthReads([
    commitmentRowsSince(memberId, today, includeFinished ? offset(today, -FINISHED_DAYS) : today),
    db.healthIdeaSnooze.findMany({ where: { memberId, until: { gt: dbDate(today) } }, take: 50, select: { ideaKey: true } }),
    db.healthCommitmentReminder.findUnique({ where: { memberId }, select: { nextAt: true } }),
  ]);
  const specs = await openSpecs(memberId, rows, signal);
  const snoozed = new Set(snoozes.map((s) => s.ideaKey));
  const later = new Set(ideaKeys.filter((key) => healthIdeaLookupKeys(memberId, key).candidates.some((c) => snoozed.has(c))));
  const reminders: Reminders = !reminder ? "unasked" : reminder.nextAt ? "on" : "off";
  const items: Commitment[] = [], finished: Commitment[] = [];
  for (const [i, row] of rows.entries()) {
    const item = commitment(row, specs[i]);
    if (item.endsOn && item.endsOn < today) finished.push(item);
    else items.push(item);
  }
  return { items, finished, later, reminders };
}

// MARK: - Writes

async function authorize(auth: HostedNativeMemberAuth, tx: Prisma.TransactionClient) {
  await assertGameMemberAuthCurrentTx(auth, tx);
  await assertBrowserVaultMemberAuthority({ memberId: auth.member.id, prisma: tx });
  // Serializes this member's commitment writes.
  await tx.$queryRaw`SELECT id FROM hosted_member WHERE id = ${auth.member.id} FOR UPDATE`;
}

/** Start an idea at this week's step from the member's own numbers. */
export async function startCommitment(auth: HostedNativeMemberAuth, key: IdeaKey, facts: Facts | null, signal: AbortSignal, lengthWeeks = 4) {
  const memberId = auth.member.id;
  const { timeZone } = await memberToday(memberId);
  const def = idea(key) as { goal?: number };
  const offer = facts?.offers.find((o) => o.idea === key)
    ?? (def.goal ? { idea: key, goal: def.goal, threshold: null, weeks: null } : null);
  if (!offer) throw conflict("Murph can't count this one from your data yet.");
  const spec: Spec = { idea: key, goal: offer.goal, threshold: offer.threshold, weeks: offer.weeks };
  const id = randomUUID();
  const [specEncrypted] = await sealHealthTexts([{ ...binding(memberId, id), value: JSON.stringify(spec) }], signal);
  const keys = healthIdeaLookupKeys(memberId, key);
  try {
    await getPrisma().$transaction(async (tx) => {
      await authorize(auth, tx);
      const today = goalDay(new Date(), timeZone);
      const active = await tx.healthCommitment.findMany({ where: { memberId, ...activeOn(today) }, select: { ideaKey: true }, take: MAX_ACTIVE + 1 });
      if (active.some((r) => keys.candidates.includes(r.ideaKey))) throw conflict("That's already on your list.");
      if (active.length >= MAX_ACTIVE) throw conflict("Finish or stop one first.");
      await tx.healthCommitment.create({ data: { id, memberId, ideaKey: keys.current, specEncrypted, startedOn: dbDate(today),
        endsOn: dbDate(offset(mondayOf(today), lengthWeeks * 7 - 1)) } });
      await tx.healthIdeaSnooze.deleteMany({ where: { memberId, ideaKey: { in: keys.candidates } } });
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw conflict("That's already on your list.");
    throw error;
  }
  const reminder = await getPrisma().healthCommitmentReminder.findUnique({ where: { memberId }, select: { nextAt: true } });
  return { id, reminders: (!reminder ? "unasked" : reminder.nextAt ? "on" : "off") as Reminders };
}

export type Action = { action: "done" | "undo"; date: string } | { action: "easier" | "pause" | "resume" | "stop" };

export async function readCommitment(memberId: string, id: string, today: string, signal: AbortSignal) {
  const [row] = await commitmentRowsSince(memberId, today, offset(today, -FINISHED_DAYS), id);
  if (!row) throw gameNotFound();
  const [spec] = await openSpecs(memberId, [row], signal);
  return { row, item: commitment(row, spec) };
}

export async function actOnCommitment(auth: HostedNativeMemberAuth, id: string, change: Action, signal: AbortSignal) {
  const memberId = auth.member.id;
  const { today, timeZone } = await memberToday(memberId);
  const { row, item } = await readCommitment(memberId, id, today, signal);
  if (item.endsOn && item.endsOn < today) throw conflict("This goal has finished.");
  const db = getPrisma();
  let data: Prisma.HealthCommitmentUpdateManyMutationInput | null = null;
  if (change.action === "done" || change.action === "undo") {
    if (idea(item.spec.idea).counter !== "tap") throw conflict("Your watch counts this one.");
    if (![today, offset(today, -1)].includes(change.date) || change.date < item.startedOn) throw conflict("Only today or yesterday.");
  } else if (change.action === "easier") {
    const next = easier(item.spec);
    if (!next) throw conflict("This is as easy as it goes.");
    const [specEncrypted] = await sealHealthTexts([{ ...binding(memberId, id), value: JSON.stringify(next) }], signal);
    data = { specEncrypted };
  } else if (change.action === "pause") {
    data = { pausedUntil: dbDate(offset(mondayOf(today), 7)) };
  } else if (change.action === "resume") {
    data = { pausedUntil: null };
  } else {
    data = { stoppedAt: new Date() };
  }
  await db.$transaction(async (tx) => {
    await authorize(auth, tx);
    // Another device's change wins: this one asks again.
    const where = { id, memberId, ...activeOn(goalDay(new Date(), timeZone)), specEncrypted: row.specEncrypted };
    if (change.action === "done" || change.action === "undo") {
      if (!(await tx.healthCommitment.count({ where }))) throw conflict("This changed. Try again.");
      const key = { commitmentId: id, date: dbDate(change.date) };
      if (change.action === "done") await tx.healthCommitmentDay.createMany({ data: [key], skipDuplicates: true });
      else await tx.healthCommitmentDay.deleteMany({ where: key });
    } else if (!(await tx.healthCommitment.updateMany({ where, data: data! })).count) {
      throw conflict("This changed. Try again.");
    }
  });
  return change.action !== "stop";
}

export async function snoozeIdea(auth: HostedNativeMemberAuth, key: IdeaKey) {
  const memberId = auth.member.id;
  const { today } = await memberToday(memberId);
  const { current, candidates } = healthIdeaLookupKeys(memberId, key);
  await getPrisma().$transaction(async (tx) => {
    await authorize(auth, tx);
    await tx.healthIdeaSnooze.deleteMany({ where: { memberId, ideaKey: { in: candidates } } });
    await tx.healthIdeaSnooze.create({ data: { memberId, ideaKey: current, until: dbDate(offset(today, SNOOZE_DAYS)) } });
  });
}

/** Monday 9:00, or Thursday 9:00 when that comes first, in the member's own time. */
export function nextReminder(now: Date, timeZone: string) {
  const today = goalDay(now, timeZone);
  for (let n = 0; n <= 7; n++) {
    const date = offset(today, n),
      weekday = distance(date, mondayOf(date));
    if (weekday !== 0 && weekday !== 3) continue;
    const at = resolveFloatingIsoTimestampInTimeZone(date + "T09:00:00", timeZone)?.timestamp;
    if (at && new Date(at) > now) return new Date(at);
  }
  return new Date(now.getTime() + 7 * 86_400_000);
}

export async function setReminders(auth: HostedNativeMemberAuth, on: boolean) {
  const memberId = auth.member.id;
  const { timeZone } = await memberToday(memberId);
  const nextAt = on ? nextReminder(new Date(), timeZone) : null;
  await getPrisma().$transaction(async (tx) => {
    await authorize(auth, tx);
    await tx.healthCommitmentReminder.upsert({ where: { memberId }, create: { memberId, nextAt }, update: { nextAt } });
  });
  return { reminders: (on ? "on" : "off") as Reminders };
}
