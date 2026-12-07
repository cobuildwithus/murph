import "server-only";
import { addDaysToIsoDate, toLocalDayKey } from "@murphai/contracts";
import { hostedAuthRateLimitStorage } from "../better-auth/rate-limit";
import { hostedOnboardingError } from "../hosted-onboarding/errors";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { assertHealthEnabled } from "../health-wins/flag";
import { assertPrivateHealthAuthority, withInputAuthority } from "../health-wins/input-authority";
import { loadPublishedCompanionMetricReplica } from "../device-sync/companion-numbers";
import { mondayOf } from "../health-you/commitments/catalog";
import { day, dbDate } from "../health-you/commitments/sealed";
import { currentTimePublication, readTimePublication } from "../health-you/read";
import { getPrisma } from "../prisma";
import { balanceView, cardQuote, openQuoteBook, ownerQuotes, quoteCleared } from "./owner-view";
import { isStrength, storedPin, type OpenedRow } from "./earning-week";
import { explicitRunPlan, resolvedGamePlan, type GameTaskSchedule } from "./game-facts";
import { cleanTimeTask } from "./task-input";
import { lookupTimeTask } from "./task-resolver";
import { runEstimatePoints } from "./run-estimate";
import { workoutCalendar } from "./workout-source";
import { earningDay } from "./day";
import { openTimeReceipts, weekStartSchema } from "./receipt";

async function memberTimeDay(memberId: string, signal: AbortSignal) {
  const replica = await loadPublishedCompanionMetricReplica({ memberId, signal, metricKeys: [], requestedShards: ["core"] });
  const publishedZone = replica.state === "ready" ? replica.client.replica.meals?.timeZone : null;
  const profile = publishedZone ? null : await getPrisma().gameProfile.findUnique({ where: { memberId }, select: { timeZone: true } });
  return earningDay(new Date(), { publishedZone, profileZone: profile?.timeZone });
}

type TimeRange = { today?: string; from?: string; through?: string };

/** Inclusive local-day window. The owner endpoint omits the window for a lifetime balance. */
export async function readTime(auth: HostedNativeMemberAuth, range: TimeRange = {}, signal = new AbortController().signal) {
  return withTimeAuthority(auth, () => readBalance(auth.member.id, range, signal));
}

function withTimeAuthority<T>(auth: HostedNativeMemberAuth, read: (checkAuthority: () => Promise<void>) => Promise<T>) {
  const checkAuthority = () => {
    assertHealthEnabled();
    return assertPrivateHealthAuthority(auth);
  };
  return withInputAuthority(checkAuthority, () => read(checkAuthority));
}

async function currentPublication(memberId: string, signal: AbortSignal, clock: Date) {
  const saved = await readTimePublication(memberId, signal);
  return saved && await currentTimePublication(getPrisma(), memberId, saved, clock) ? saved : null;
}

async function typedGamePlan(text: string, memberId: string, revision: string, signal: AbortSignal,
  checkAuthority: () => Promise<void>, game?: GameTaskSchedule) {
  const run = explicitRunPlan(text);
  if (run) return run;
  const task = await lookupTimeTask(text, memberId, revision, signal, "publication", checkAuthority);
  return task ? resolvedGamePlan(task, game) : null;
}

export async function consumeTimeQuoteBudget(memberId: string) {
  const budget = await hostedAuthRateLimitStorage(getPrisma()).consume(`health-time-quote:member:${memberId}`, { max: 60, window: 60 });
  if (!budget.allowed) throw hostedOnboardingError({
    code: "HEALTH_TIME_429", httpStatus: 429, retryable: true, message: "Please wait a minute and try again.",
  });
}

export function quoteTimeTask(auth: HostedNativeMemberAuth, raw: string, signal: AbortSignal,
  game?: GameTaskSchedule) {
  return withTimeAuthority(auth, async checkAuthority => {
    const memberId = auth.member.id;
    const text = cleanTimeTask(raw);
    if (!text) return null;
    const clock = new Date();
    const published = await currentPublication(memberId, signal, clock);
    if (!published?.eligible || published.asOf !== toLocalDayKey(clock, published.timeZone)) return null;
    const day = published.asOf;
    const rows = await weekRows(memberId, mondayOf(day), false);
    const current = openQuoteBook(await openTimeReceipts(memberId, rows, signal));
    if (!current || !quoteCleared(current.pin, published, day)) return null;
    const plan = await typedGamePlan(text, memberId, current.catalogVersion, signal, checkAuthority, game);
    if (!plan || (!game && isStrength(plan.kind) && !current.book.hasFixedSchedule("lift"))) return null;
    const amount = cardQuote({ ...plan, day }, current, published, clock)?.amount;
    return amount != null && amount > 0 ? amount : null;
  });
}

async function recordingEstimateDay(memberId: string, clock: Date, zone: string, pins: OpenedRow[]) {
  const zones = new Map<string, string>(), legacyWeeks = new Set<string>();
  for (const row of pins) {
    const pin = storedPin([row])?.pin;
    if (pin?.zone) zones.set(pin.week, pin.zone);
    if (pin?.version === "time-3") legacyWeeks.add(pin.week);
  }
  const timedDay = workoutCalendar(zone, zones)(clock.getTime());
  if (!legacyWeeks.size) return timedDay;
  // Legacy receipts use the recorder's stored profile-zone date.
  const profile = await getPrisma().gameProfile.findUnique({ where: { memberId }, select: { timeZone: true } });
  if (!profile) return null;
  const savedDay = toLocalDayKey(clock, profile.timeZone);
  if (legacyWeeks.has(mondayOf(savedDay))) return savedDay;
  return legacyWeeks.has(mondayOf(timedDay)) ? null : timedDay;
}

export function readRunEstimate(auth: HostedNativeMemberAuth, signal: AbortSignal) {
  return withTimeAuthority(auth, async () => {
    const memberId = auth.member.id, clock = new Date();
    const published = await currentPublication(memberId, signal, clock);
    if (!published?.eligible || published.asOf !== toLocalDayKey(clock, published.timeZone)) return null;
    const today = published.asOf;
    const firstWeek = mondayOf(addDaysToIsoDate(today, -2)), lastWeek = mondayOf(addDaysToIsoDate(today, 2));
    const rows = await weekRows(memberId, firstWeek, true, lastWeek);
    const pins = await openTimeReceipts(memberId, rows.filter(row => row.kind === "week_pin"), signal);
    if (!pins.length) return null;
    const runDay = await recordingEstimateDay(memberId, clock, published.timeZone, pins);
    if (!runDay) return null;
    const week = mondayOf(runDay);
    const pin = pins.find(row => row.weekStart === week);
    if (!pin) return null;
    const facts = rows.filter(row => row.kind !== "week_pin" && mondayOf(day(row.day)) === week);
    const current = openQuoteBook([pin, ...await openTimeReceipts(memberId, facts, signal)]);
    if (!current || !quoteCleared(current.pin, published, runDay)) return null;
    return runEstimatePoints(current, runDay, clock.getTime(), published.zones.includes(runDay));
  });
}

function quoteWeeks(today: string, range: TimeRange, published: Awaited<ReturnType<typeof readTimePublication>>) {
  const weeks = new Map<string, OpenedRow[]>();
  if (published?.eligible && published.asOf === today) {
    for (const n of [-2,0,2]) {
      const week = mondayOf(addDaysToIsoDate(today,n));
      if (!range.from || range.from <= week) weeks.set(week,[]);
    }
  }
  return weeks;
}

async function readBalance(memberId: string, range: TimeRange, signal: AbortSignal) {
  const entries = getPrisma().healthTimeEntry;
  const dayRange = { gte: range.from && dbDate(range.from), lte: range.through && dbDate(range.through) };
  const rows = await entries.findMany({
    where: { memberId, kind: { not: "workout_alias" }, day: dayRange },
    orderBy: { sequence: "desc" },
  });
  const balance = balanceView(), clock = new Date();
  if (!rows.length && !await entries.findFirst({ where: { memberId, day: dayRange, kind: "workout_alias" }, select: { sequence: true } })) {
    return { ...balance.finish(), cards: [], ideas: {} };
  }
  const published = await currentPublication(memberId, signal, clock);
  const today = range.today ?? (published ? toLocalDayKey(clock, published.timeZone) : await memberTimeDay(memberId, signal));
  const monday = mondayOf(today), weeks = quoteWeeks(today,range,published);
  const selected = rows.filter(r => r.kind !== "week_pin" || weeks.has(day(r.day)));
  for (let start = 0; start < selected.length; start += 64) {
    for (const receipt of await openTimeReceipts(memberId, selected.slice(start, start + 64), signal)) {
      balance.add(receipt,today,monday);
      weeks.get(receipt.weekStart)?.push(receipt);
    }
  }
  const complete = (!range.from || range.from <= monday) && (!range.through || range.through >= today);
  for (const opened of weeks.values()) opened.reverse();
  const quotes = complete ? await ownerQuotes(memberId, today, clock, weeks, published, signal) : { cards: [], ideas: {} };
  return { ...balance.finish(), ...quotes };
}

function weekRows(memberId: string, weekStart: string, includeAliases = true, lastWeek = weekStart) {
  return getPrisma().healthTimeEntry.findMany({
    where: { memberId, ...(!includeAliases && { kind: { not: "workout_alias" } }), day: { gte: dbDate(weekStart), lte: dbDate(addDaysToIsoDate(lastWeek, 6)) } },
    orderBy: { sequence: "asc" },
  });
}

/** A pricing read observes the week's rows and the member-wide sequence in one snapshot. */
export async function readTimeWeek(memberId: string, weekStart: string, signal?: AbortSignal) {
  weekStartSchema.parse(weekStart);
  const db = getPrisma();
  return withInputAuthority(async () => {
    assertHealthEnabled();
    await assertBrowserVaultMemberAuthority({ memberId, prisma: db });
  }, async () => {
    const [latest, rows] = await db.$transaction([
      db.healthTimeEntry.findFirst({ where: { memberId }, orderBy: { sequence: "desc" }, select: { sequence: true } }),
      weekRows(memberId, weekStart),
    ], { isolationLevel: "RepeatableRead" });
    return { lastSequence: latest?.sequence ?? 0, rows: await openTimeReceipts(memberId, rows, signal) };
  });
}
