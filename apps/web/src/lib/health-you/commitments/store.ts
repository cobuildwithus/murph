import "server-only";
import { randomUUID } from "node:crypto";
import { resolveFloatingIsoTimestampInTimeZone, toLocalDayKey } from "@murphai/contracts";
import { Prisma } from "@prisma/client";
import * as z from "@murphai/contracts/zod-runtime";
import type { HostedNativeMemberAuth } from "../../better-auth/native-auth";
import { assertBrowserVaultMemberAuthority } from "../../browser-vault/authority";
import { assertGameMemberAuthCurrentTx } from "../../game/http/auth";
import { gameNotFound } from "../../game/http/errors";
import { openHealthTexts, sealHealthTexts } from "../../health-wins/crypto";
import { healthIdeaLookupKeys } from "../../hosted-onboarding/contact-privacy-core";
import { hostedOnboardingError } from "../../hosted-onboarding/errors";
import { settleHealthReads } from "../../health-wins/input-authority";
import { getPrisma } from "../../prisma";
import type { CommitmentDetail, Idea, Reminders, ThisWeekRow } from "../contract";
import { distance, offset } from "../engine/model";
import {
  at, count, dateLabel, easier, goalPhrase, hint, idea, ideaKeys, isIdea, mondayOf, pageTitle, rowTitle,
  thousands, week, type Facts, type IdeaKey, type Spec, type Watch,
} from "./catalog";

/** Enough to try a few at once without the page becoming a to-do list. */
const MAX_ACTIVE = 6;
const SNOOZE_DAYS = 14;

const specSchema = z.object({
  idea: z.string().refine(isIdea),
  goal: z.number().int().positive(),
  threshold: z.number().int().nullable(),
  weeks: z.number().int().positive().nullable(),
});

function conflict(message: string) {
  return hostedOnboardingError({ code: "HEALTH_COMMITMENT_CONFLICT", httpStatus: 409, message });
}
const day = (value: Date) => value.toISOString().slice(0, 10);
const dbDate = (value: string) => new Date(value + "T00:00:00Z");
function binding(memberId: string, id: string) {
  return { memberId, table: "health_commitment", rowId: id, field: "spec" } as const;
}

export async function memberToday(memberId: string, now = new Date()) {
  const profile = await getPrisma().gameProfile.findUnique({ where: { memberId }, select: { timeZone: true } });
  const timeZone = profile?.timeZone ?? "UTC";
  return { timeZone, today: toLocalDayKey(now, timeZone) };
}

type Row = Awaited<ReturnType<typeof activeRows>>[number];
async function activeRows(memberId: string, today: string, where: Prisma.HealthCommitmentWhereInput = {}) {
  return getPrisma().healthCommitment.findMany({
    where: { memberId, stoppedAt: null, ...where },
    orderBy: { createdAt: "asc" },
    take: MAX_ACTIVE + 1,
    include: { days: { where: { date: { gte: dbDate(offset(today, -182)) } }, select: { date: true } } },
  });
}
async function openSpecs(memberId: string, rows: Row[], signal?: AbortSignal) {
  const texts = await openHealthTexts(rows.map((r) => ({ ...binding(memberId, r.id), value: r.specEncrypted })), signal);
  return texts.map((text) => specSchema.parse(JSON.parse(text)) as Spec);
}

export interface Commitment {
  id: string;
  spec: Spec;
  startedOn: string;
  pausedUntil: string | null;
  taps: Set<string>;
}
function commitment(row: Row, spec: Spec): Commitment {
  return {
    id: row.id, spec, startedOn: day(row.startedOn), pausedUntil: row.pausedUntil ? day(row.pausedUntil) : null,
    taps: new Set(row.days.map((d) => day(d.date))),
  };
}

/** Everything the Health page needs about commitments, read live so a change shows at once. */
export async function readCommitments(memberId: string, today: string, signal: AbortSignal) {
  const db = getPrisma();
  const [rows, snoozes, reminder] = await settleHealthReads([
    activeRows(memberId, today),
    db.healthIdeaSnooze.findMany({ where: { memberId, until: { gt: dbDate(today) } }, take: 50, select: { ideaKey: true } }),
    db.healthCommitmentReminder.findUnique({ where: { memberId }, select: { nextAt: true } }),
  ]);
  const specs = await openSpecs(memberId, rows, signal);
  const snoozed = new Set(snoozes.map((s) => s.ideaKey));
  const later = new Set(ideaKeys.filter((key) => healthIdeaLookupKeys(memberId, key).candidates.some((c) => snoozed.has(c))));
  const reminders: Reminders = !reminder ? "unasked" : reminder.nextAt ? "on" : "off";
  return { items: rows.map((row, i) => commitment(row, specs[i])), later, reminders };
}

// MARK: - The page

const watchNames: Record<Watch, { name: string; your: string; metric: "restingHeartRate" | "steps" | "sleep" | "hrv" }> = {
  rhr: { name: "Resting heart rate", your: "your resting heart rate", metric: "restingHeartRate" },
  steps: { name: "Daily steps", your: "your daily steps", metric: "steps" },
  sleep: { name: "Sleep", your: "your sleep", metric: "sleep" },
  hrv: { name: "HRV", your: "your HRV", metric: "hrv" },
};
function format(watch: Watch, value: number) {
  if (watch === "rhr") return `${Math.round(value)} bpm`;
  if (watch === "steps") return thousands(value);
  if (watch === "hrv") return `${Math.round(value)} ms`;
  const minutes = Math.round(value);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
const step: Record<Watch, number> = { rhr: 1, steps: 300, sleep: 10, hrv: 2 };

function average(facts: Facts, watch: Watch, end: string, days: number) {
  const values = Array.from({ length: days }, (_, n) => at(facts[watch], facts, offset(end, -n))).filter(
    (v): v is number => v !== null,
  );
  return values.length >= Math.min(3, days) ? values.reduce((a, b) => a + b, 0) / values.length : null;
}
/** The number a commitment watches now, and how it moved since the commitment began. */
function watched(facts: Facts | null, watch: Watch | null, startedOn: string) {
  if (!facts || !watch) return null;
  // Today's steps aren't finished.
  const now = average(facts, watch, watch === "steps" ? offset(facts.asOf, -1) : facts.asOf, 7);
  if (now === null) return null;
  const { name, metric } = watchNames[watch];
  const base = average(facts, watch, offset(startedOn, -1), 14);
  const value = format(watch, now);
  if (base === null || distance(facts.asOf, startedOn) < 7) return { metric, name, value, words: "starting point", better: null };
  const change = now - base;
  if (Math.abs(change) < step[watch]) return { metric, name, value, words: `no change since ${dateLabel(startedOn)}`, better: null };
  return {
    metric, name, value,
    words: `${change < 0 ? "down" : "up"} from ${format(watch, base).replace(/ (bpm|ms)$/, "")} on ${dateLabel(startedOn)}`,
    better: watch === "rhr" ? change < 0 : change > 0,
  };
}

function isPaused(item: Commitment, today: string) {
  return item.pausedUntil !== null && item.pausedUntil > today;
}

export function commitmentRows(items: Commitment[], facts: Facts | null, today: string): ThisWeekRow[] {
  return items.map((item) => {
    const { spec } = item;
    const { count: done } = week(facts, spec, mondayOf(today), item.taps);
    const paused = isPaused(item, today);
    const watch = paused ? null : watched(facts, idea(spec.idea).watches, item.startedOn);
    return {
      kind: "commitment" as const,
      id: item.id,
      idea: spec.idea,
      title: rowTitle(spec),
      icon: idea(spec.idea).icon,
      count: done,
      goal: spec.goal,
      text: paused ? "Paused" : `${done} of ${spec.goal}`,
      progress: Math.min(1, done / spec.goal),
      paused,
      watch: watch?.better ? { text: `${watch.name} ${watch.value.replace(/ bpm$/, "")}`, words: watch.words } : null,
    };
  });
}

function planTexts(key: IdeaKey, offer: { goal: number; last: number | null }) {
  const unit = idea(key).unit;
  return {
    last: offer.last,
    goal: offer.goal,
    lastText: offer.last === null ? null : count(offer.last, unit),
    goalText: count(offer.goal, unit),
  };
}

/** Murph's ideas the member hasn't started or put off, the ones worth the most first. */
export function commitmentIdeas(facts: Facts | null, items: Commitment[], later: ReadonlySet<IdeaKey>): Idea[] {
  const taken = new Set(items.map((i) => i.spec.idea));
  const offers = facts?.offers ?? ideaKeys.flatMap((key) => {
    const goal = (idea(key) as { goal?: number }).goal;
    return goal ? [{ idea: key, goal, threshold: null, weeks: null, last: null }] : [];
  });
  return offers
    .filter((o): o is typeof o & { idea: IdeaKey } => isIdea(o.idea) && !taken.has(o.idea) && !later.has(o.idea))
    .sort((a, b) => (b.weeks ?? 0) - (a.weeks ?? 0))
    .map((offer) => {
      const def = idea(offer.idea);
      const now = def.watches && facts ? average(facts, def.watches, facts.asOf, 7) : null;
      return {
        key: offer.idea,
        title: def.title,
        icon: def.icon,
        hint: hint(offer as Spec),
        weeks: offer.weeks,
        good: def.good,
        plan: planTexts(offer.idea, offer),
        counts: def.counter === "tap" ? `Tap Done each ${def.unit[1]}` : "Your watch counts it",
        watches: now !== null && def.watches && def.counter === "tap"
          ? `Murph watches ${watchNames[def.watches].your}: ${format(def.watches, now)} now` : null,
      };
    });
}

export function commitmentDetail(item: Commitment, facts: Facts | null, today: string, reminders: Reminders): CommitmentDetail {
  const { spec } = item;
  const def = idea(spec.idea);
  const monday = mondayOf(today);
  const now = week(facts, spec, monday, item.taps);
  const index = distance(today, monday);
  const marks = now.done.map((hit, i) => (hit ? "done" : i === index ? "today" : "rest") as "done" | "today" | "rest");
  const first = [mondayOf(item.startedOn), offset(monday, -35)].sort().at(-1)!;
  const weeks = Array.from({ length: distance(monday, first) / 7 + 1 }, (_, n) => {
    const start = offset(first, 7 * n);
    return { label: dateLabel(start), count: week(facts, spec, start, item.taps).count };
  });
  const minutes = def.counter === "zone2";
  const watch = watched(facts, def.watches, item.startedOn);
  const softer = easier(spec);
  return {
    id: item.id,
    idea: spec.idea,
    title: pageTitle(spec),
    icon: def.icon,
    hint: hint(spec),
    figure: minutes
      ? { big: `${now.count} min`, small: `of ${spec.goal} this week` }
      : { big: `${now.count} of ${spec.goal}`, small: def.unit[0] === "runs" || def.unit[0] === "sessions" ? "this week" : `${def.unit[0]} this week` },
    days: def.counter === "steps" ? null : marks,
    bars: def.counter === "steps" && facts
      ? {
        values: Array.from({ length: 7 }, (_, n) => (n <= index ? at(facts.steps, facts, offset(monday, n)) : null)),
        line: spec.threshold ?? 0,
        lineText: thousands(spec.threshold ?? 0),
        today: index,
      }
      : null,
    weeks,
    goal: spec.goal,
    watch: watch && { metric: watch.metric, name: watch.name, value: watch.value, words: watch.words, better: watch.better },
    gain: spec.weeks,
    tap: def.counter === "tap",
    doneToday: item.taps.has(today),
    paused: isPaused(item, today) ? `Paused until ${dateLabel(item.pausedUntil!)}` : null,
    easier: softer && pageTitle(softer),
    reminders,
    share: now.count > 0 || weeks.length > 1
      ? `${minutes ? `${now.count} of ${spec.goal} min of zone 2` : `${now.count} of ${goalPhrase(spec)}`} this week`
      : null,
  };
}

// MARK: - Writes

async function authorize(auth: HostedNativeMemberAuth, tx: Prisma.TransactionClient) {
  await assertGameMemberAuthCurrentTx(auth, tx);
  await assertBrowserVaultMemberAuthority({ memberId: auth.member.id, prisma: tx });
  // Serializes this member's commitment writes.
  await tx.$queryRaw`SELECT id FROM hosted_member WHERE id = ${auth.member.id} FOR UPDATE`;
}

/** Start an idea at this week's step from the member's own numbers. */
export async function startCommitment(auth: HostedNativeMemberAuth, key: IdeaKey, facts: Facts | null, signal: AbortSignal) {
  const memberId = auth.member.id;
  const { today } = await memberToday(memberId);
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
      const active = await tx.healthCommitment.findMany({ where: { memberId, stoppedAt: null }, select: { ideaKey: true }, take: MAX_ACTIVE + 1 });
      if (active.some((r) => keys.candidates.includes(r.ideaKey))) throw conflict("That's already on your list.");
      if (active.length >= MAX_ACTIVE) throw conflict("Finish or stop one first.");
      await tx.healthCommitment.create({ data: { id, memberId, ideaKey: keys.current, specEncrypted, startedOn: dbDate(today) } });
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
  const [row] = await activeRows(memberId, today, { id });
  if (!row) throw gameNotFound();
  const [spec] = await openSpecs(memberId, [row], signal);
  return { row, item: commitment(row, spec) };
}

export async function actOnCommitment(auth: HostedNativeMemberAuth, id: string, change: Action, signal: AbortSignal) {
  const memberId = auth.member.id;
  const { today } = await memberToday(memberId);
  const { row, item } = await readCommitment(memberId, id, today, signal);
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
    const where = { id, memberId, stoppedAt: null, specEncrypted: row.specEncrypted };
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
  const today = toLocalDayKey(now, timeZone);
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


/** Settings export: every goal with its dates and done days, ideas put off, and the texts answer. Null when there's none. */
export async function exportCommitments(memberId: string) {
  const db = getPrisma();
  const [rows, snoozes, reminder] = await settleHealthReads([
    db.healthCommitment.findMany({
      where: { memberId }, orderBy: { createdAt: "asc" }, take: 500,
      include: { days: { orderBy: { date: "asc" }, take: 400, select: { date: true } } },
    }),
    db.healthIdeaSnooze.findMany({ where: { memberId }, take: 50 }),
    db.healthCommitmentReminder.findUnique({ where: { memberId }, select: { nextAt: true } }),
  ]);
  if (!rows.length && !snoozes.length && !reminder) return null;
  return async () => {
    const specs = await openSpecs(memberId, rows);
    const named = new Map(ideaKeys.flatMap((key) => healthIdeaLookupKeys(memberId, key).candidates.map((c) => [c, key] as const)));
    return {
      goals: rows.map((row, i) => ({
        ...specs[i], startedOn: day(row.startedOn), pausedUntil: row.pausedUntil && day(row.pausedUntil),
        stoppedAt: row.stoppedAt, done: row.days.map((d) => day(d.date)),
      })),
      putOff: snoozes.map((s) => ({ idea: named.get(s.ideaKey) ?? null, until: day(s.until) })),
      texts: !reminder ? null : reminder.nextAt ? "on" : "off",
    };
  };
}
