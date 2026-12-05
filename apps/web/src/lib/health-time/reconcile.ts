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
import { closingPayment, earningVersions, pay, replayWeek, storedPin } from "./earning-week";
import { weekGames } from "./game-facts";
import { prepareTimeEntries, type TimeProposal } from "./ledger";
import { weekRecordings } from "./recorder-facts";
import { readTimeWeek } from "./read";
import { buildPin, canPinWeek, eligibleDay, movementDays, vaultFacts } from "./vault-facts";

type Publication = { inputs: YouInputs; revision: string };
type Context = { member: string; clock: Date; signal: AbortSignal; inputs?: YouInputs;
  revision: string; sourceRevision: string; observedAt: string; dates: Set<string> };

async function pendingWeeks(member: string, monday: string, inputs?: YouInputs) {
  const available = [];
  if (inputs) {
    for (let week = offset(monday, -7); week >= inputs.historyFrom; week = offset(week, -7)) {
      if (canPinWeek(inputs, week)) available.push(week);
    }
  }
  const rows = await getPrisma().$queryRaw<{ week: string }[]>`
    WITH pins AS (
      SELECT day FROM health_time_entry WHERE member_id=${member} AND kind='week_pin'
    ), candidates AS (
      SELECT day FROM pins WHERE day < ${monday}::date
      UNION SELECT w FROM unnest(${available}::date[]) w WHERE w >= (SELECT min(day) FROM pins)
    )
    SELECT to_char(c.day,'YYYY-MM-DD') AS week FROM candidates c
    WHERE NOT EXISTS (SELECT 1 FROM health_time_entry WHERE member_id=${member} AND kind='week_seal' AND day=c.day+6)
    ORDER BY c.day LIMIT 2`;
  return [...rows.map(r => r.week), monday];
}

async function reconcileWeek(c: Context, week: string) {
  const { member, inputs, clock, signal } = c;
  signal.throwIfAborted();
  const { rows, lastSequence } = await readTimeWeek(member, week, signal);
  if (rows.some(r => r.kind === "week_seal")) return [];
  const pin = rows.length ? storedPin(rows) : inputs && buildPin(inputs, week);
  if (!pin?.zone) return [];
  const games = await weekGames(member, week, signal, inputs ? "publication" : "event");
  const proposals: TimeProposal[] = [];
  if (!rows.length) {
    const schedule = await games.primarySchedule();
    if (schedule) {
      pin.schedule = { lift: schedule.days };
      pin.schedule_provenance = { lift: { source: "game", evidenceKey: schedule.key } };
    }
    proposals.push({
      kind: "week_pin", weekStart: week, version: 3,
      state: { pin: { ...pin }, ...earningVersions, revision: c.sourceRevision, publication: c.revision },
    });
  }
  const book = replayWeek(pin, rows);
  const photos = await games.photos(pin.zone, clock, d => c.dates.has(d));
  const recordings = await weekRecordings(member, week, pin.zone, clock, c.dates, signal);
  const candidates = [...photos, ...recordings.facts, ...(inputs ? vaultFacts(inputs, pin, clock, c.dates) : [])];
  candidates.sort((a,b) => a.action.received.localeCompare(b.action.received) || a.action.day.localeCompare(b.action.day) ||
    a.sourceId.localeCompare(b.sourceId));
  for (const candidate of candidates) {
    const receipt = pay(book, candidate);
    if (receipt) proposals.push(receipt);
  }
  // Never close over unseen payable vault observations on a photo-only call.
  if (inputs || toLocalDayKey(new Date(c.observedAt), pin.zone) > offset(week, 8) || (!pin.movement_ok && !pin.sleep_provider)) {
    const close = closingPayment(book, week, toLocalDayKey(clock, pin.zone));
    if (close) proposals.push(close);
  }
  if (!proposals.length) return [];
  const write = await prepareTimeEntries(member, lastSequence, proposals, async tx => {
    signal.throwIfAborted();
    const valid = await currentTimePublication(tx, member, c, clock, true) && await games.unchanged(tx) && await recordings.unchanged(tx);
    signal.throwIfAborted();
    return valid;
  }, signal);
  signal.throwIfAborted();
  const result = await getPrisma().$transaction(write, { isolationLevel: "ReadCommitted" });
  return result.status === "retry" ? null : proposals.filter((_,i) => result.entries[i].inserted);
}

function publicationContext({ inputs, revision }: Publication) {
  if (!inputs.timeObservedAt) return null;
  return {
    revision, sourceRevision: inputs.sourceRevision, observedAt: inputs.timeObservedAt,
    asOf: inputs.asOf, timeZone: inputs.timeZone, eligible: eligibleDay(inputs, inputs.asOf), dates: movementDays(inputs),
  };
}

export async function reconcileTime(member: string, published?: Publication, clock = new Date(), signal = AbortSignal.timeout(12000)) {
  if (!isHealthTimeEnabled(member)) return [];
  const db = getPrisma();
  return withInputAuthority(() => assertBrowserVaultMemberAuthority({ memberId: member, prisma: db }), async () => {
    const input = published?.inputs;
    const source = published ? publicationContext(published) : await readTimePublication(member, signal);
    if (!source?.eligible || !await currentTimePublication(db, member, source, clock)) return [];
    const today = toLocalDayKey(clock, source.timeZone);
    if (today !== source.asOf) return [];
    const context = { ...source, member, inputs: input, clock, signal, dates: new Set(source.dates) };
    const admitted: TimeProposal[] = [];
    for (const week of await pendingWeeks(member, mondayOf(today), input)) {
      const rows = await reconcileWeek(context, week) ?? await reconcileWeek(context, week);
      if (!rows) break;
      admitted.push(...rows);
    }
    return admitted;
  });
}
