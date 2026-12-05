import { toLocalDayKey } from "@murphai/contracts";
import type { Prisma } from "@prisma/client";
import type { YouInputs } from "../health-you/evidence";
import { offset } from "../health-you/engine/model";
import type { Candidate } from "./earning-week";
import { weekGames } from "./game-facts";
import { weekRecordings } from "./recorder-facts";
import type { Time3Pin } from "./types";
import { vaultFacts } from "./vault-facts";
import { Week } from "./week";

const frequencies = ["aerobic", "zone", "lift", "sauna"] as const;

function weeklyDoses(pin: Time3Pin, candidates: Candidate[], before: string, zone: string, unresolved: boolean) {
  const kernel = new Week({ ...pin, version: "time-2" });
  const maxima = new Map<string, Map<string,number>>();
  const fullWearDates = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.sourceKind !== "vault" && toLocalDayKey(new Date(candidate.observedAt),zone) >= before) continue;
    const fact = kernel.assess(candidate.action);
    if (typeof fact === "string") continue;
    if (fact.slot === "steps" && candidate.action.full_wear === true) fullWearDates.add(fact.day);
    const days = maxima.get(fact.slot) ?? new Map<string,number>();
    days.set(fact.day,Math.max(fact.dose,days.get(fact.day) ?? 0));
    maxima.set(fact.slot,days);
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

/** Four observed weeks, using the same qualification and daily maximum as settlement. */
export async function priorHistory(member: string, pin: Time3Pin, catalogVersion: string, inputs: YouInputs, dates: Set<string>, clock: Date, signal: AbortSignal) {
  const history: Time3Pin["history"] = {};
  const guards: ((tx: Prisma.TransactionClient) => Promise<boolean>)[] = [];
  const result = { history, async unchanged(tx: Prisma.TransactionClient) {
    for (const guard of guards) if (!await guard(tx)) return false;
    return true;
  } };
  if (inputs.historyFrom > offset(pin.week,-28) || !pin.zone) return result;
  const totals = new Map<string, number[]>();
  for (let back = 4; back > 0; back--) {
    signal.throwIfAborted();
    const week = offset(pin.week,-7 * back);
    const past = { ...pin, week };
    const games = await weekGames(member,week,signal,"publication");
    const photos = await games.photos(clock,catalogVersion,d => dates.has(d));
    const recordings = await weekRecordings(member,week,pin.zone,clock,dates,signal);
    guards.push(games.unchanged, recordings.unchanged);
    const candidates = [...photos.candidates,...recordings.facts,...vaultFacts(inputs,past,clock,dates)];
    for (const [slot,dose] of weeklyDoses(past,candidates,pin.week,pin.zone,photos.unresolved)) {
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
