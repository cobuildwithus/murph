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
import { closingPayment, earningVersions, pay, replayWeek, storedPin, type OpenedRow } from "./earning-week";
import { weekGames } from "./game-facts";
import { prepareTimeEntries, type TimeProposal } from "./ledger";
import { weekRecordings } from "./recorder-facts";
import { readTimeWeek } from "./read";
import type { PacedPin } from "./types";
import { workoutCandidates, connectedWorkoutProviders, readWorkoutReservations, knownWorkoutCopies } from "./workout-admission";
import { projectedCopyId, type ProjectedWorkout } from "./workout-source";
import { zoneDays, buildPin, canPinWeek, eligibleDay, movementDays, vaultFacts } from "./vault-facts";

type Publication = { inputs: YouInputs; revision: string; time?: { eligible: boolean; dates: string[] } };
type EventRequest = { source: TimeEvent; expires: number };
type Context = { member: string; clock: Date; signal: AbortSignal; inputs?: YouInputs;
  revision: string; sourceRevision: string; observedAt: string; legacyDates: Set<string>; dates: Set<string>; workouts: ProjectedWorkout[]; zones: Set<string>; event?: EventRequest };

function adjacentWeeks(day: string) {
  return [...new Set([-1,0,1].map(n => mondayOf(offset(day,n))))];
}

async function pendingWeeks(member: string, monday: string, inputs?: YouInputs) {
  const available = [];
  if (inputs) {
    for (let week = offset(monday, -7); week >= inputs.historyFrom; week = offset(week, -7)) {
      if (canPinWeek(inputs, week)) available.push(week);
    }
  }
  const typed = inputs?.typedWorkouts ?? [];
  const known = await knownWorkoutCopies(member,typed.map(projectedCopyId));
  const workoutWeeks = inputs ? [...new Set([
    ...typed.filter(w => !known.has(projectedCopyId(w))).flatMap(w => adjacentWeeks(toLocalDayKey(w.start,inputs.timeZone))),
    ...(inputs.evidence.workouts ?? []).flatMap(w => typeof w.start === "string" && typeof w.date === "string" ? adjacentWeeks(w.date) : []),
  ])] : [];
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
      UNION SELECT day-6 FROM health_time_entry WHERE member_id=${member} AND kind='week_seal'
        AND day=ANY(${workoutWeeks.map(week => offset(week,6))}::date[])
      UNION SELECT ${monday}::date
      WHERE ${monday}::date >= COALESCE((SELECT day FROM floor),${monday}::date)) c ORDER BY c.day`;
  return rows.map(r => r.week);
}

function vaultCandidates(c: Context, pin: PacedPin) {
  return c.inputs ? vaultFacts(c.inputs,pin,c.clock,c.dates) : [];
}

async function recordingSources(c: Context, pin: PacedPin, zone: string) {
  const event = c.event?.source;
  const adjacent = pin.version === "time-5";
  if (event?.kind === "photo") return null;
  const id = event?.kind === "recording" ? event.recordingId : undefined;
  return weekRecordings(c.member,pin.week,zone,c.clock,c.dates,c.signal,id,adjacent);
}

async function scanSources(c: Context, pin: PacedPin, zone: string, catalogVersion: string, sealed: boolean) {
  const { member, clock, signal, inputs, dates } = c;
  const event = c.event?.source;
  const games = sealed || event?.kind === "recording" ? null : await weekGames(member,pin.week,signal,
    event ? "event" : "publication",event?.gameId,event?.entryId);
  const photos = await games?.photos(clock,catalogVersion,day => dates.has(day));
  const recordings = await recordingSources(c,pin,zone);
  let movement = recordings?.facts ?? [];
  let vault = vaultCandidates(c,pin);
  if (pin.version === "time-5") {
    movement = workoutCandidates(pin,c.workouts,[...movement,...vault.filter(v => v.action.start_s !== undefined)],dates,c.zones,clock,c.observedAt);
    vault = vault.filter(v => v.action.start_s === undefined);
  }
  const candidates = [...(photos?.candidates ?? []), ...movement, ...vault];
  // A publication can first expose several copies together. Break that tie in workout order.
  const start = (c: (typeof candidates)[number]) => Number(c.action.start_s ?? Number.MAX_SAFE_INTEGER);
  candidates.sort((a,b) => Number(Boolean(a.action.recorded))-Number(Boolean(b.action.recorded)) ||
    Date.parse(a.observedAt) - Date.parse(b.observedAt) || start(a) - start(b) || a.sourceId.localeCompare(b.sourceId));
  const reservations = await readWorkoutReservations(member,pin.week,movement,signal);
  return { games, recordings, candidates, reservations, canSeal: Boolean(inputs && !photos?.unresolved) };
}

async function openingPin(c: Context, pin: PacedPin, inputs: YouInputs, games: Awaited<ReturnType<typeof weekGames>> | null) {
  const prior = await priorHistory(c.member,pin,earningVersions.catalogVersion,inputs,c.dates,c.clock,c.signal);
  pin.history = prior.history;
  const schedule = await games?.primarySchedule(earningVersions.catalogVersion);
  if (schedule) {
    pin.schedule = { lift: schedule.days };
    pin.schedule_provenance = { lift: { source: "game", evidenceKey: schedule.key } };
  }
  const receipt: TimeProposal = { kind: "week_pin", weekStart: pin.week, version: 3,
    state: { pin: { ...pin }, ...earningVersions, revision: c.sourceRevision, publication: c.revision } };
  return { receipt, unchanged: prior.unchanged };
}

function priceCandidates(pin: PacedPin, rows: OpenedRow[], scan: Awaited<ReturnType<typeof scanSources>>, today: string) {
  const proposals: TimeProposal[] = [];
  const frozen = rows.find(row => row.kind === "week_pin");
  const modelVersion = frozen ? frozen.state.modelVersion : earningVersions.modelVersion;
  if (typeof modelVersion !== "string") throw Error("Invalid frozen model version.");
  const book = replayWeek(pin,rows);
  for (const candidate of scan.candidates) {
    const { action, sourceId } = candidate;
    const timed = candidate.sourceKind === "workout";
    const interval: [number,number] = [Number(action.start_s),Number(action.end_s)];
    const match = timed && scan.reservations.match(sourceId,interval);
    if (match === "reserved") continue;
    if (match) {
      proposals.push({ kind: "workout_alias", day: match.day, copyId: sourceId, occurrenceId: match.owner, interval });
      scan.reservations.reserve(sourceId,match.owner,match.day,interval);
      continue;
    }
    if (action.recorded && !action.original || mondayOf(action.day) !== pin.week) continue;
    const receipt = pay(book,candidate);
    if (receipt && timed) scan.reservations.reserve(sourceId,sourceId,action.day,interval);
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
  const providers = !rows.length && inputs ? await connectedWorkoutProviders(getPrisma(),member,week,inputs.timeZone) : { workouts: [], pace: [] };
  const pin = frozen?.pin ?? (!rows.length && inputs ? buildPin(inputs,week,providers.workouts,providers.pace) : null);
  if (!pin?.zone) return [];
  if (pin.version === "time-3") {
    if (sealed) return [];
    c = { ...c, dates: c.legacyDates };
  }
  const scan = await scanSources(c,pin,pin.zone,frozen?.catalogVersion ?? earningVersions.catalogVersion,sealed);
  const proposals: TimeProposal[] = [];
  const opening = !rows.length && inputs ? await openingPin(c,pin,inputs,scan.games) : null;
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
  const dates = time?.dates ?? movementDays(inputs);
  return {
    legacyDates: movementDays(inputs,true), zones: zoneDays(inputs,dates),
    revision, sourceRevision: inputs.sourceRevision, observedAt: inputs.timeObservedAt,
    asOf: inputs.asOf, timeZone: inputs.timeZone, ...(time ?? { eligible: eligibleDay(inputs,inputs.asOf), dates: movementDays(inputs) }),
  };
}

export async function reconcileTime(member: string, published?: Publication, clock = new Date(), signal = AbortSignal.timeout(12000), event?: EventRequest) {
  if (!isHealthEnabled()) return [];
  const db = getPrisma();
  return withInputAuthority(() => assertBrowserVaultMemberAuthority({ memberId: member, prisma: db }), async () => {
    const input = published?.inputs;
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
      const context = { ...source, member, inputs: input, clock, signal, workouts: input?.typedWorkouts ?? [], legacyDates: new Set(source.legacyDates), zones: new Set(source.zones), dates: new Set(source.dates), event };
      const weeks = event ? await eventWeeks(member,event.source) : await pendingWeeks(member,mondayOf(today),input);
      let retry = false;
      for (const week of weeks) {
        const rows = await reconcileWeek(context,week);
        if (!rows) { retry = true; break; }
        admitted.push(...rows);
      }
      if (!retry) break;
    }
    return admitted;
  });
}
