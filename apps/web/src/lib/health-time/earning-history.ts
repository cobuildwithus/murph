import { toLocalDayKey } from "@murphai/contracts";
import type { Prisma } from "@prisma/client";
import type { YouInputs } from "../health-you/evidence";
import { offset } from "../health-you/engine/model";
import { readTimeWeek } from "./read";
import { factSchema, storedPin, type OpenedRow, type Candidate } from "./earning-week";
import { weekGames } from "./game-facts";
import { weekRecordings } from "./recorder-facts";
import type { PacedPin } from "./types";
import { dailyVaultFacts, legacyVaultFacts } from "./vault-facts";
import { Week } from "./week";

const frequencies = ["aerobic", "zone", "lift", "sauna"] as const;

function* previousWinners(receipts: OpenedRow[], before: string) {
  for (const row of receipts) {
    if (row.kind !== "occurrence") continue;
    const { received, fact } = row.settlement.state;
    if (typeof received !== "string" || received >= before) continue;
    const winner = factSchema.parse(fact);
    yield winner;
  }
}

function weeklyDoses(pin: PacedPin, candidates: Candidate[], receipts: OpenedRow[], before: string, zone: string, unresolved: boolean) {
  const kernel = new Week({ ...pin, version: "time-2" });
  const maxima = new Map<string, Map<string,number>>();
  const fullWearDates = new Set<string>();
  function record(slot: string, date: string, dose: number) {
    const days = maxima.get(slot) ?? new Map<string, number>();
    days.set(date, Math.max(dose, days.get(date) ?? 0));
    maxima.set(slot, days);
  }
  for (const winner of previousWinners(receipts, before)) {
    if (winner.method !== "recorded") record(winner.slot, winner.day, winner.dose);
  }
  for (const candidate of candidates) {
    if (candidate.sourceKind !== "vault" && toLocalDayKey(new Date(candidate.observedAt),zone) >= before) continue;
    if (candidate.action.op === "workout") continue; // Pinned workouts enter history through their receipts.
    const fact = kernel.assess(candidate.action);
    if (typeof fact === "string") continue;
    if (fact.slot === "steps" && candidate.action.full_wear === true) fullWearDates.add(fact.day);
    record(fact.slot, fact.day, fact.dose);
  }
  const amounts = new Map<string,number>();
  for (const slot of frequencies) {
    if (slot === "lift" && unresolved) continue;
    const days = maxima.get(slot);
    if (days) amounts.set(slot,Array.from(days.values()).reduce((sum,v) => sum + v,0));
    else if (slot !== "sauna" && fullWearDates.size === 7) amounts.set(slot,0);
  }
  return amounts;
}

async function historicalSources(member: string, past: PacedPin, pinned: boolean, catalog: string, inputs: YouInputs,
  dates: Set<string>, clock: Date, signal: AbortSignal) {
  const vault = (pinned ? dailyVaultFacts : legacyVaultFacts)(inputs,past,clock,dates);
  const games = await weekGames(member,past.week,signal,"publication");
  const photos = await games.photos(clock,catalog,d => dates.has(d));
  if (pinned) return { candidates: vault.filter(c => c.action.kind === "steps_day"), unresolved: photos.unresolved, guards: [games.unchanged] };
  const recordings = await weekRecordings(member,past.week,past.zone!,clock,dates,signal);
  return { candidates: [...photos.candidates,...recordings.facts,...vault], unresolved: photos.unresolved,
    guards: [games.unchanged,recordings.unchanged] };
}

/** Four observed weeks, using the same qualification and daily maximum as settlement. */
export async function priorHistory(member: string, pin: PacedPin, catalogVersion: string, inputs: YouInputs, dates: Set<string>, clock: Date, signal: AbortSignal) {
  const history: PacedPin["history"] = {};
  const guards: ((tx: Prisma.TransactionClient) => Promise<boolean>)[] = [];
  const result = { history, async unchanged(tx: Prisma.TransactionClient) {
    for (const guard of guards) if (!await guard(tx)) return false;
    return true;
  } };
  if (!pin.zone) return result;
  const totals = new Map<string, number[]>();
  for (let back = 4; back > 0; back--) {
    signal.throwIfAborted();
    const week = offset(pin.week,-7 * back);
    const { rows } = await readTimeWeek(member, week, signal);
    const historical = storedPin(rows);
    if (!historical && inputs.historyFrom > week) continue;
    const past = historical?.pin ?? { ...pin, week };
    const sources = await historicalSources(member,past,Boolean(historical),catalogVersion,inputs,dates,clock,signal);
    guards.push(...sources.guards);
    for (const [slot,dose] of weeklyDoses(past,sources.candidates,rows,pin.week,past.zone ?? pin.zone,sources.unresolved)) {
      const weeks = totals.get(slot) ?? [];
      weeks.push(dose);
      totals.set(slot,weeks);
    }
  }
  for (const slot of frequencies) {
    const weeks = totals.get(slot);
    if (weeks?.length === 4) history[slot] = weeks.reduce((sum,v) => sum + v,0) / 4;
  }
  return result;
}
