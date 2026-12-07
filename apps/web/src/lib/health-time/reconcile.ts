import { dbDate } from "../health-you/commitments/sealed";
import { openTimeReceipts } from "./receipt";
import "server-only";
import { toLocalDayKey } from "@murphai/contracts";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { isHealthEnabled } from "../health-wins/flag";
import { withInputAuthority } from "../health-wins/input-authority";
import { mondayOf } from "../health-you/commitments/catalog";
import { offset } from "../health-you/engine/model";
import type { YouInputs } from "../health-you/evidence";
import { currentTimePublication, readTimePublication } from "../health-you/read";
import { getPrisma } from "../prisma";
import type { TimeEvent } from "./event";
import { priorHistory } from "./earning-history";
import { closingPayment, earningVersions, pay, replayWeek, storedPin, type Candidate, type OpenedRow } from "./earning-week";
import { weekGames } from "./game-facts";
import { prepareTimeEntries, type TimeProposal } from "./ledger";
import { weekRecordings } from "./recorder-facts";
import { readTimeWeek } from "./read";
import type { PacedPin } from "./types";
import { workoutCandidates, connectedWorkoutProviders, readWorkoutReservations } from "./workout-admission";
import { workoutCalendar, workoutForPin } from "./workout-source";
import { datedClearance, buildPin, canPinWeek, dailyVaultFacts, legacyVaultFacts } from "./vault-facts";

const newPinReceiptVersion = 4;

type Publication = { inputs: YouInputs; revision: string; time?: ReturnType<typeof datedClearance> };
type EventRequest = { source: TimeEvent; expires: number };
type Context = { earningDay: ReturnType<typeof workoutCalendar>; member: string; clock: Date; signal: AbortSignal; inputs?: YouInputs;
  revision: string; sourceRevision: string; observedAt: string; legacyDates: Set<string>; dates: Set<string>; workouts: ReturnType<typeof workoutCandidates>; zones: Set<string>; event?: EventRequest };

function adjacentWeeks(day: string) {
  return [...new Set([-2,0,2].map(delta => mondayOf(offset(day,delta))))];
}

async function workoutRouting(memberId: string, today: string, defaultZone: string, clock: Date, signal: AbortSignal, inputs?: YouInputs, event?: EventRequest) {
  const weeks = event ? await eventWeeks(memberId,event.source) : await pendingWeeks(memberId,mondayOf(today),inputs);
  if (event?.source.kind === "photo") return { weeks, earningDay: workoutCalendar(defaultZone) };
  const nearby = new Set(weeks.flatMap(week => [-7,0,7].map(delta => offset(week,delta))));
  const rows = await getPrisma().healthTimeEntry.findMany({ where:{memberId,kind:"week_pin",day:{in:[...nearby].map(dbDate)}} });
  const zones = new Map<string,string>();
  for (const row of await openTimeReceipts(memberId,rows,signal)) {
    const pin = storedPin([row])?.pin;
    if (pin?.zone) zones.set(pin.week,pin.zone);
  }
  const earningDay = workoutCalendar(defaultZone,zones), currentWeek = mondayOf(earningDay(clock.getTime()));
  // The current instant can already belong to an adjacent open pin after travel.
  if (!event && zones.has(currentWeek) && !weeks.includes(currentWeek)) weeks.push(currentWeek);
  return { earningDay, weeks };
}

async function pendingWeeks(member: string, monday: string, inputs?: YouInputs) {
  const available = [];
  if (inputs) {
    for (let week = offset(monday, -7); week >= inputs.historyFrom; week = offset(week, -7)) {
      if (canPinWeek(inputs, week)) available.push(week);
    }
  }
  const rows = await getPrisma().$queryRaw<{ week: string }[]>`
    WITH pins AS (
      SELECT day, sequence FROM health_time_entry WHERE member_id=${member} AND kind='week_pin'
    ), floor AS (
      SELECT day FROM pins ORDER BY sequence LIMIT 1
    ), candidates AS (
      SELECT day FROM pins WHERE day < ${monday}::date
      UNION SELECT w FROM unnest(${available}::date[]) w WHERE w >= (SELECT day FROM floor)
    ), prior AS (SELECT c.day FROM candidates c
    WHERE c.day >= (SELECT day FROM floor) AND NOT EXISTS (SELECT 1 FROM health_time_entry
      WHERE member_id=${member} AND kind='week_seal' AND day=c.day+6)
    ORDER BY c.day LIMIT 2)
    SELECT to_char(c.day,'YYYY-MM-DD') AS week FROM (
      SELECT day FROM prior
      UNION SELECT ${monday}::date
      WHERE ${monday}::date >= COALESCE((SELECT day FROM floor),${monday}::date)) c ORDER BY c.day`;
  return rows.map(r => r.week);
}

function byArrival(left: Candidate, right: Candidate) {
  return Date.parse(left.observedAt) - Date.parse(right.observedAt);
}

function byWorkoutArrival(left: Candidate, right: Candidate) {
  const aliasOnly = (candidate: Candidate) => candidate.action.recorded === true ? 1 : 0;
  const start = (candidate: Candidate) => candidate.action.op === "workout" ? candidate.action.interval[0] : Number.MAX_SAFE_INTEGER;
  return aliasOnly(left) - aliasOnly(right) || byArrival(left,right) ||
    start(left) - start(right) || left.sourceId.localeCompare(right.sourceId);
}

async function scanSources(context: Context, pin: PacedPin, zone: string, catalogVersion: string, sealed: boolean) {
  const { member, clock, signal, inputs } = context;
  const event = context.event?.source;
  const games = sealed || event?.kind === "recording" ? null : await weekGames(member,pin.week,signal,
    event ? "event" : "publication",event?.gameId,event?.entryId);
  async function sources(dates: Set<string>, timed: boolean) {
    const photos = await games?.photos(clock,catalogVersion,day => dates.has(day));
    const recordings = event?.kind === "photo" ? null : await weekRecordings(member,pin.week,zone,clock,dates,signal,event?.recordingId,timed ? context.earningDay : undefined);
    return { games, photos, recordings, canSeal: Boolean(inputs && !photos?.unresolved) };
  }
  if (pin.version === "time-3") {
    const dates = context.legacyDates, scan = await sources(dates,false);
    const candidates = [...scan.photos?.candidates ?? [],...scan.recordings?.facts ?? [],...inputs ? legacyVaultFacts(inputs,pin,clock,dates) : []];
    candidates.sort((left,right) => byArrival(left,right) || left.sourceId.localeCompare(right.sourceId));
    return { ...scan,candidates,reservations:null };
  }
  const dates = context.dates, scan = await sources(dates,true);
  const from = offset(pin.week,-1), through = offset(pin.week,7);
  const inWindow = (candidate: Candidate) => candidate.action.day >= from && candidate.action.day <= through;
  const recordings = scan.recordings?.facts.filter(inWindow) ?? [];
  for (const {action} of recordings) action.zones_allowed_on_day = context.zones.has(action.day);
  const movement = [...context.workouts.filter(inWindow).map(candidate => workoutForPin(candidate, pin)),
    ...recordings];
  const candidates = [...scan.photos?.candidates ?? [],...movement,...inputs ? dailyVaultFacts(inputs,pin,clock,dates) : []];
  return { ...scan, candidates:candidates.sort(byWorkoutArrival), reservations:await readWorkoutReservations(member,movement,signal) };
}

async function openingPin(c: Context, pin: PacedPin, inputs: YouInputs, games: Awaited<ReturnType<typeof weekGames>> | null) {
  const prior = await priorHistory(c.member,pin,earningVersions.catalogVersion,inputs,c.dates,c.clock,c.signal);
  pin.history = prior.history;
  const schedule = await games?.primarySchedule(earningVersions.catalogVersion);
  if (schedule) {
    pin.schedule = { lift: schedule.days };
    pin.schedule_provenance = { lift: { source: "game", evidenceKey: schedule.key } };
  }
  // Older Web skips pin receipts it cannot price. The settlement kernel stays time-5.
  const receipt: TimeProposal = { kind: "week_pin", weekStart: pin.week, version: newPinReceiptVersion,
    state: { pin: { ...pin }, ...earningVersions, revision: c.sourceRevision, publication: c.revision } };
  return { receipt, unchanged: prior.unchanged };
}

function priceCandidates(pin: PacedPin, rows: OpenedRow[], scan: Awaited<ReturnType<typeof scanSources>>, today: string) {
  const proposals: TimeProposal[] = [...scan.reservations?.corrections ?? []];
  const pinReceipt = rows.find(row => row.kind === "week_pin") ?? {state: earningVersions, version: newPinReceiptVersion};
  const {modelVersion} = pinReceipt.state;
  if (typeof modelVersion !== "string") throw Error("Invalid frozen model version.");
  const book = replayWeek(pin,rows);
  for (const candidate of scan.candidates) {
    const { action, sourceId } = candidate;
    if (action.op === "workout") {
      const alias = scan.reservations?.alias(sourceId,action.interval);
      if (alias) {
        if (alias !== "reserved") proposals.push(alias);
        continue;
      }
      if (action.recorded && !action.original || mondayOf(action.day) !== pin.week) continue;
    }
    const receipt = pay(book,candidate,pinReceipt.version);
    if (receipt && action.op === "workout") scan.reservations?.reserve(sourceId,sourceId,action.day,action.interval);
    if (receipt) proposals.push({ ...receipt, modelVersion });
  }
  const close = scan.canSeal && closingPayment(book,pin.week,today);
  if (close) proposals.push({ ...close, modelVersion });
  return proposals;
}

async function reconcileWeek(c: Context, week: string) {
  const { member, inputs, clock, signal } = c;
  signal.throwIfAborted();
  const { rows, lastSequence } = await readTimeWeek(member,week,signal);
  const sealed = rows.some(r => r.kind === "week_seal");
  const frozen = storedPin(rows);
  const unopened = rows.every(row => row.kind === "workout_alias");
  const providers = unopened && inputs ? await connectedWorkoutProviders(getPrisma(),member,week,inputs.timeZone) : { workouts: [], pace: [] };
  const pin = frozen?.pin ?? (unopened && inputs ? buildPin(inputs,week,providers.workouts,providers.pace) : null);
  if (!pin?.zone) return [];
  if (sealed && pin.version === "time-3") return [];
  const scan = await scanSources(c,pin,pin.zone,frozen?.catalogVersion ?? earningVersions.catalogVersion,sealed);
  const proposals: TimeProposal[] = [];
  const opening = unopened && inputs ? await openingPin(c,pin,inputs,scan.games) : null;
  if (opening) proposals.push(opening.receipt);
  proposals.push(...priceCandidates(pin,rows,scan,toLocalDayKey(clock,pin.zone)));
  if (!proposals.length) return [];
  const { games, recordings } = scan;
  const write = await prepareTimeEntries(member, lastSequence, proposals, async tx => {
    signal.throwIfAborted();
    const valid = await currentTimePublication(tx,member,c,clock,true)
      && (!opening || await opening.unchanged(tx) && JSON.stringify(providers) === JSON.stringify(await connectedWorkoutProviders(tx,member,week,pin.zone!)))
      && (!games || await games.unchanged(tx))
      && (!recordings || await recordings.unchanged(tx));
    signal.throwIfAborted();
    return valid;
  }, signal);
  signal.throwIfAborted();
  const result = await commitTimeBatch(write,c.event?.expires);
  return result.status === "retry" ? null : proposals.filter((_,i) => result.entries[i].inserted);
}

export async function commitTimeBatch(write: Awaited<ReturnType<typeof prepareTimeEntries>>, expires?: number) {
  const db = getPrisma();
  if (expires === undefined) return db.$transaction(write,{ isolationLevel: "ReadCommitted" });
  function remaining(deadline: number) {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw Error("Time event expired.");
    return ms;
  }
  const budget = remaining(expires);
  return db.$transaction(async tx => {
    const limit = remaining(expires) + "ms";
    await tx.$queryRaw`SELECT set_config('lock_timeout',${limit},true),set_config('statement_timeout',${limit},true)`;
    return write(tx);
  },{ isolationLevel: "ReadCommitted", timeout: budget, maxWait: budget });
}

async function eventWeeks(member: string, source: TimeEvent) {
  if (source.kind === "recording") {
    const row = await getPrisma().healthActivity.findFirst({ where: { id: source.recordingId,memberId: member,deletedAt: null }, select: { day: true } });
    return row ? adjacentWeeks(row.day) : [];
  }
  const rows = await getPrisma().$queryRaw<{ day: string }[]>`
    SELECT to_char(p.day_one + e.day_index,'YYYY-MM-DD') AS day FROM game_entry e
    JOIN game_player p USING (member_id,game_id)
    WHERE e.id=${source.entryId} AND e.member_id=${member} AND e.game_id=${source.gameId}`;
  return rows.map(r => mondayOf(r.day));
}

function publicationContext({ inputs, revision, time }: Publication) {
  if (!inputs.timeObservedAt) return null;
  return { ...(time ?? datedClearance(inputs)), revision, sourceRevision: inputs.sourceRevision,
    observedAt: inputs.timeObservedAt, asOf: inputs.asOf, timeZone: inputs.timeZone };
}

/** Late device copies can attach to an existing owner without opening or pricing its week. */
async function publicationAliases(context: Context) {
  const { member, signal, clock, workouts: candidates } = context;
  if (!candidates.length) return [];
  const sequence = await getPrisma().healthTimeEntry.findFirst({ where: { memberId: member },
    orderBy: { sequence: "desc" }, select: { sequence: true } });

  const reservations = await readWorkoutReservations(member,candidates,signal);
  const proposals: TimeProposal[] = [...reservations.corrections];
  for (const { action,sourceId } of candidates.sort(byWorkoutArrival)) {
    const alias = reservations.alias(sourceId,action.interval);
    if (alias && alias !== "reserved") proposals.push(alias);
  }
  if (!proposals.length) return [];
  const write = await prepareTimeEntries(member,sequence?.sequence ?? 0,proposals,
    tx => currentTimePublication(tx,member,context,clock,true),signal);
  const result = await commitTimeBatch(write);
  return result.status === "retry" ? null : proposals.filter((_,index) => result.entries[index].inserted);
}

export async function reconcileTime(member: string, published?: Publication, clock = new Date(), signal = AbortSignal.timeout(12000), event?: EventRequest) {
  if (!isHealthEnabled()) return [];
  const db = getPrisma();
  return withInputAuthority(() => assertBrowserVaultMemberAuthority({ memberId: member, prisma: db }), async () => {
    const input = published?.inputs;
    // The commitment's source date is outside the workout revision used by Time.
    const typedWorkouts = (input?.typedWorkouts ?? []).map(source => {
      const workout = { ...source };
      delete workout.sourceDay;
      return workout;
    });
    const admitted: TimeProposal[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const source = published ? publicationContext(published) : await readTimePublication(member,signal);
      if (!source?.eligible) break;
      if (!await currentTimePublication(db,member,source,clock)) {
        if (published) break;
        continue;
      }
      const today = toLocalDayKey(clock,source.timeZone);
      if (today !== source.asOf) break;
      const { earningDay, weeks } = await workoutRouting(member,today,source.timeZone,clock,signal,input,event);
      const dates = new Set(source.dates), zones = new Set(source.zones);
      const workouts = workoutCandidates(earningDay,typedWorkouts,dates,zones,clock,source.observedAt,input?.evidence);
      const context = { ...source, earningDay, member, inputs:input, clock, signal, workouts,
        legacyDates:new Set(source.legacyDates), zones, dates, event };
      let retry = false;
      for (const week of weeks) {
        const rows = await reconcileWeek(context,week);
        if (!rows) { retry = true; break; }
        admitted.push(...rows);
      }
      if (!retry && input && !event) {
        const aliases = await publicationAliases(context);
        if (aliases) admitted.push(...aliases);
        else retry = true;
      }
      if (!retry) break;
    }
    return admitted;
  });
}
