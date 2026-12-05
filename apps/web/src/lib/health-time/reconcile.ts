import "server-only";
import { toLocalDayKey } from "@murphai/contracts";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { isHealthTimeEnabled } from "../health-wins/flag";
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
import { neighboringReceipts, readTimeWeek } from "./read";
import type { PacedPin } from "./types";
import { groupedWorkouts, connectedWorkoutProviders } from "./workout-groups";
import { stageWorkouts, type StagedWorkout } from "./workout-source";
import { ambulatory } from "./typed-workout";
import { zoneDays, buildPin, canPinWeek, eligibleDay, movementDays, vaultFacts } from "./vault-facts";

type Publication = { inputs: YouInputs; revision: string; time?: { eligible: boolean; dates: string[]; workouts?: StagedWorkout[] } };
type EventRequest = { source: TimeEvent; expires: number };
type Context = { member: string; clock: Date; signal: AbortSignal; inputs?: YouInputs;
  revision: string; sourceRevision: string; observedAt: string; dates: Set<string>; workouts: StagedWorkout[]; zones: Set<string>; event?: EventRequest };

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
    SELECT to_char(c.day,'YYYY-MM-DD') AS week FROM (SELECT day FROM prior UNION ALL SELECT ${monday}::date
      WHERE ${monday}::date >= COALESCE((SELECT day FROM floor),${monday}::date)) c ORDER BY c.day`;
  return rows.map(r => r.week);
}

function vaultCandidates(c: Context, pin: PacedPin) {
  return c.inputs ? vaultFacts(c.inputs,pin,c.clock,c.dates) : [];
}

async function recordingSources(c: Context, pin: PacedPin, zone: string) {
  const event = c.event?.source;
  const adjacent = pin.version === "time-5";
  if (event?.kind === "photo" && !adjacent) return null;
  const id = !adjacent && event?.kind === "recording" ? event.recordingId : undefined;
  return weekRecordings(c.member,pin.week,zone,c.clock,c.dates,c.signal,id,adjacent);
}

async function scanSources(c: Context, pin: PacedPin, zone: string, catalogVersion: string) {
  const { member, clock, signal, inputs, dates } = c;
  const event = c.event?.source;
  const games = event?.kind === "recording" ? null : await weekGames(member,pin.week,signal,
    event ? "event" : "publication",event?.gameId,event?.entryId);
  const photos = await games?.photos(clock,catalogVersion,day => dates.has(day));
  const recordings = await recordingSources(c,pin,zone);
  let movement = recordings?.facts ?? [];
  if (pin.version === "time-5") {
    const groups = groupedWorkouts(pin,c.workouts,movement,c.dates,c.zones,clock);
    movement = [...movement.filter(r => !ambulatory(r.action.kind) && mondayOf(r.action.day) === pin.week),
      ...groups.filter(g => g.ready).map(g => g.candidate)];
  }
  const candidates = [...(photos?.candidates ?? []), ...movement, ...vaultCandidates(c,pin)];
  candidates.sort((a,b) => Date.parse(a.observedAt) - Date.parse(b.observedAt) || a.sourceId.localeCompare(b.sourceId));
  return { games, recordings, candidates, canSeal: Boolean(inputs && !photos?.unresolved) };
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

function priceCandidates(pin: PacedPin, rows: OpenedRow[], scan: Awaited<ReturnType<typeof scanSources>>, today: string, nearby: OpenedRow[]) {
  const proposals: TimeProposal[] = [];
  const frozen = rows.find(row => row.kind === "week_pin");
  const modelVersion = frozen ? frozen.state.modelVersion : earningVersions.modelVersion;
  if (typeof modelVersion !== "string") throw Error("Invalid frozen model version.");
  const book = replayWeek(pin,rows);
  for (const row of nearby) {
    if (row.kind !== "occurrence") continue;
    const fact = row.settlement.state.fact;
    const span = fact && typeof fact === "object" && !Array.isArray(fact) && fact.interval;
    if (Array.isArray(span) && typeof span[0] === "number" && typeof span[1] === "number") {
      const ids = fact && typeof fact === "object" && !Array.isArray(fact) && fact.copy_ids;
      book.rememberInterval([span[0],span[1]], Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
    }
  }
  for (const candidate of scan.candidates) {
    const receipt = pay(book,candidate);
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
  if (rows.some(r => r.kind === "week_seal")) return [];
  const frozen = storedPin(rows);
  const providers = !rows.length && inputs ? await connectedWorkoutProviders(getPrisma(),member,week,inputs.timeZone) : [];
  const pin = rows.length ? frozen?.pin : inputs && buildPin(inputs,week,providers);
  if (!pin?.zone) return [];
  const scan = await scanSources(c,pin,pin.zone,frozen?.catalogVersion ?? earningVersions.catalogVersion);
  const proposals: TimeProposal[] = [];
  const opening = !rows.length && inputs ? await openingPin(c,pin,inputs,scan.games) : null;
  if (opening) proposals.push(opening.receipt);
  const nearby = pin.version === "time-5" && scan.candidates.some(c => c.sourceKind === "workout")
    ? await neighboringReceipts(member,week,signal) : [];
  proposals.push(...priceCandidates(pin,rows,scan,toLocalDayKey(clock,pin.zone),nearby));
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
    return row ? [mondayOf(row.day)] : [];
  }
  const rows = await getPrisma().$queryRaw<{ day: string }[]>`
    SELECT to_char(p.day_one + e.day_index,'YYYY-MM-DD') AS day FROM game_entry e
    JOIN game_player p USING (member_id,game_id)
    WHERE e.id=${source.entryId} AND e.member_id=${member} AND e.game_id=${source.gameId}`;
  return rows.map(r => mondayOf(r.day));
}

function publicationContext({ inputs, revision, time }: Publication, clock: Date) {
  if (!inputs.timeObservedAt) return null;
  const dates = time?.dates ?? movementDays(inputs);
  return {
    zones: zoneDays(inputs,dates), workouts: time?.workouts ?? stageWorkouts(inputs.typedWorkouts ?? [],[],clock.toISOString(),inputs.timeZone),
    revision, sourceRevision: inputs.sourceRevision, observedAt: inputs.timeObservedAt,
    asOf: inputs.asOf, timeZone: inputs.timeZone, ...(time ?? { eligible: eligibleDay(inputs,inputs.asOf), dates: movementDays(inputs) }),
  };
}

export async function reconcileTime(member: string, published?: Publication, clock = new Date(), signal = AbortSignal.timeout(12000), event?: EventRequest) {
  if (!isHealthTimeEnabled(member)) return [];
  const db = getPrisma();
  return withInputAuthority(() => assertBrowserVaultMemberAuthority({ memberId: member, prisma: db }), async () => {
    const input = published?.inputs;
    const admitted: TimeProposal[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const source = published ? publicationContext(published,clock) : await readTimePublication(member,signal);
      if (!source?.eligible) break;
      if (!await currentTimePublication(db,member,source,clock)) {
        if (published) break;
        continue;
      }
      const today = toLocalDayKey(clock,source.timeZone);
      if (today !== source.asOf) break;
      const context = { ...source, member, inputs: input, clock, signal, workouts: source.workouts ?? [], zones: new Set(source.zones), dates: new Set(source.dates), event };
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
