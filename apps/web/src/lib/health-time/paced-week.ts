import { wearables } from "./typed-workout";
import { distance, isObject } from "../health-you/engine/model";
import type { Rejection } from "./qualification";
import { bounded, classes, localDate, supportedCatalog, type Action, type Dose, type Fact, type PacedSlot, type Pin,
  type Plan, type Time3Amounts, type PacedPin, type WeekPin } from "./types";
import { Week, type Receipt } from "./week";

const modes = ["personal", "reference", "standard"] as const;
const zero = (): Time3Amounts => ({ personal: [0, 0, 0], reference: [0, 0, 0], standard: [0, 0, 0] });
/** A committed fact can be replayed without retaining its raw proof. */
export interface Time3Fact extends Fact {
  schedule_days?: number;
}

export interface Time3Receipt {
  reason: Receipt["reason"] | "invalid_schedule" | "week_sealed";
  credit: Time3Amounts;
  balance: Time3Amounts;
}
export interface SealReceipt extends Omit<Time3Receipt, "reason"> {
  reason: "window_open" | "sealed" | "already_sealed";
}

function paced(slot: string): slot is PacedSlot {
  return slot === "lift" || slot === "sauna";
}
function validSchedule(value: unknown): value is number {
  return Number.isInteger(value) && bounded(value, 1, 7);
}
function withSchedule<T extends Dose>(dose: T, plan: Plan): (T & { schedule_days?: number }) | "invalid_schedule" {
  if (!paced(dose.slot) || !("schedule_days" in plan)) return dose;
  return validSchedule(plan.schedule_days) ? { ...dose, schedule_days: plan.schedule_days } : "invalid_schedule";
}

interface Pool {
  dates: number;
  expected: number;
  pinned: boolean;
  seconds: Record<keyof Time3Amounts, [central: number, extra: number]>;
}

function poolForSlot(pin: PacedPin, slot: PacedSlot): Pool {
  const planned = pin.schedule?.[slot];
  if (planned !== undefined && !validSchedule(planned)) throw new Error("Expected one to seven scheduled dates");
  const history = pin.history[slot] ?? 0;
  const expected = planned ?? (history > 0 ? Math.max(1, Math.min(7, Math.floor(history + 0.5))) : 3);
  return { dates: 0, expected, pinned: planned !== undefined, seconds: { personal: [0, 0], reference: [0, 0], standard: [0, 0] } };
}

function share(funded: number, count: number, expected: number) {
  return Math.floor((2 * funded * Math.min(count, expected) + expected) / (2 * expected));
}

/** Attribute the new whole-week increment to this slot and release its cumulative share. */
function release(pool: Pool, counts: { before: number; after: number },
  increment: Time3Amounts, scheduleDays: number | undefined) {
  if (!counts.before && !pool.pinned && scheduleDays !== undefined) pool.expected = scheduleDays;
  pool.dates = counts.after;
  const credit = zero();
  for (const mode of modes) {
    const [central, extra] = pool.seconds[mode];
    const [, centralIncrease, highIncrease] = increment[mode];
    const newCentral = central + centralIncrease;
    const newExtra = extra + (highIncrease - centralIncrease);
    pool.seconds[mode] = [newCentral, newExtra];
    const released = (old: number, next: number) =>
      share(next, counts.after, pool.expected) - share(old, counts.before, pool.expected);
    const paid = released(central, newCentral);
    credit[mode] = [0, paid, paid + released(extra, newExtra)];
  }
  return credit;
}

/** Funding is time-2 in each valuation. The paid balances additionally reflect the release schedule. */
export class PacedWeek {
  readonly version: PacedPin["version"];
  private readonly copies = new Set<string>();
  private readonly intervals: [number, number][] = [];
  private readonly runs = new Map<string, { day: string; workout: Time3Amounts; method?: Fact["method"]; mv?: Fact["mv"]; provider?: string }>();
  private readonly dailySteps = new Map<string, Time3Amounts>();
  line(id: string) {
    const row = this.runs.get(id);
    return row ? structuredClone({ ...row, steps: null, total: row.workout }) : null;
  }
  activityDay(day: string) {
    const runs = Object.fromEntries([...this.runs].filter(([, r]) => r.day === day).map(([id]) => [id, this.line(id)]));
    return { other_steps: structuredClone(this.dailySteps.get(day) ?? zero()), runs };
  }
  private readonly member: Week;
  overlaps([start, end]: [number, number]) {
    return this.intervals.some(([s, e]) => s < end && start < e);
  }
  rememberInterval(interval: [number, number], copies: string[] = []) {
    this.intervals.push([...interval]);
    for (const id of copies) this.copies.add(id);
  }
  private readonly standard: Week;
  private readonly monday: string;
  private readonly pools: Record<PacedSlot, Pool>;
  private paid = zero();
  private closed = false;

  constructor(pin: PacedPin) {
    this.version = pin.version;
    if (!["time-3","time-4","time-5"].includes(pin.version)) throw new Error("Expected a time-3 pin");
    if (pin.schedule !== undefined && (!isObject(pin.schedule) || !Object.keys(pin.schedule).every(paced)))
      throw new Error("Invalid frequency schedule");
    const snapshot: Pin = { ...pin, version: "time-2" };
    const effort = pin.version !== "time-3" ? structuredClone(pin) : undefined;
    if (pin.version === "time-5" && pin.workout_providers?.some(p => ![...wearables,"app_recorder"].includes(p))) throw Error("Unsupported workout provider");
    if (effort?.zone_provider != null && !["apple", "garmin", "whoop"].includes(effort.zone_provider)) throw Error("Unsupported zone provider");
    this.member = new Week(snapshot, effort);
    this.standard = new Week({ ...snapshot, age: 48, sex: "2", gap: 0, coverage: 0, panel: 0, reserve: {} }, effort);
    this.monday = pin.week;
    this.pools = { lift: poolForSlot(pin, "lift"), sauna: poolForSlot(pin, "sauna") };
  }

  get balance(): Time3Amounts { return structuredClone(this.paid); }
  get funded(): Time3Amounts { return { ...this.member.balance, standard: this.standard.balance.personal }; }

  rejection(reason: Rejection | "invalid_schedule" | "week_sealed"): Time3Receipt {
    return { reason: this.closed ? "week_sealed" : reason, credit: zero(), balance: this.balance };
  }

  apply(action: Action, checkFact?: (fact: Time3Fact) => Rejection | null): Time3Receipt {
    if (this.closed) return this.rejection("week_sealed");
    const qualified = this.member.assess(action);
    if (typeof qualified === "string") return this.rejection(qualified);
    if (qualified.interval && (this.overlaps(qualified.interval) || qualified.copy_ids?.some(id => this.copies.has(id)))) return this.rejection("unresolved_interval");
    const fact = withSchedule(qualified, action);
    if (fact === "invalid_schedule") return this.rejection(fact);
    const rejected = checkFact?.(fact);
    return rejected ? this.rejection(rejected) : this.admitFact(fact);
  }

  /** Replay an authenticated, already admitted fact, exactly once in its original commit order. */
  admitFact(fact: Time3Fact): Time3Receipt {
    if (this.closed) throw new Error("Cannot fund a sealed week");
    if (!fact || ("schedule_days" in fact && (!paced(fact.slot) || !validSchedule(fact.schedule_days))))
      throw new Error("Invalid stored fact schedule");
    const counts = paced(fact.slot) ? this.member.dateCounts(fact) : null;
    const funded = { ...this.member.admitFact(fact), standard: this.standard.admitFact(fact).personal };
    if (fact.interval) this.rememberInterval(fact.interval, fact.copy_ids);
    const credit = counts && paced(fact.slot)
      ? release(this.pools[fact.slot], counts, funded, fact.schedule_days)
      : funded;
    for (const mode of modes) {
      this.paid[mode][1] += credit[mode][1];
      this.paid[mode][2] += credit[mode][2];
    }
    if (fact.run) this.runs.set(fact.id, { day: fact.day, workout: structuredClone(credit),
      ...(fact.method && { method: fact.method, provider: fact.provider, mv: fact.mv }) });
    if (this.version !== "time-3" && fact.slot === "steps") {
      const total = this.dailySteps.get(fact.day) ?? zero();
      for (const mode of modes) {
        total[mode][1] += credit[mode][1];
        total[mode][2] += credit[mode][2];
      }
      this.dailySteps.set(fact.day, total);
    }
    return { reason: modes.some(k => credit[k][2] > 0) ? "ok" : "no_increment", credit, balance: this.balance };
  }

  estimate(plan: Plan): Time3Amounts | null {
    if (this.closed || !supportedCatalog(plan)) return null;
    if (this.member.hasSeen(plan.id)) return this.version !== "time-3" && plan.kind === "running" ? null : zero();
    let dose: Dose | null;
    if (classes.get(plan.kind)?.rule === "sauna") {
      if (typeof plan.id !== "string" || typeof plan.received !== "string") return null;
      const fact = this.member.assess({ ...plan, id: plan.id, received: plan.received });
      if (typeof fact === "string") return null;
      dose = fact;
    } else {
      const planned = this.member.planDose(plan);
      if (planned === "step_card") return this.stepCard(plan.kind, plan.dose, plan.day, plan.pre_count, plan.cadences);
      dose = planned;
    }
    if (!dose) return null;
    const fact = withSchedule(dose, plan);
    if (fact === "invalid_schedule") return null;
    const funded = { ...this.member.previewFact(fact), standard: this.standard.previewFact(fact).personal };
    return paced(fact.slot)
      ? release(structuredClone(this.pools[fact.slot]), this.member.dateCounts(fact), funded, fact.schedule_days)
      : funded;
  }

  /** Advance a disposable quote book with a planned dose. No observation or ledger row is created. */
  projectPlan(plan: Plan & { id: string }) {
    if (this.closed) return false;
    const dose = this.member.planDose(plan);
    if (!dose || dose === "step_card") return false;
    this.admitFact({ ...dose, id: plan.id });
    return true;
  }

  standardRemainders() {
    const remainder = (p: Pool) => p.seconds.standard[0] - share(p.seconds.standard[0], p.dates, p.expected);
    return { strength_session: remainder(this.pools.lift), traditional_sauna: remainder(this.pools.sauna) };
  }

  stepCard(kind: string, minutes: number, day: string, preCount: unknown, cadences?: unknown): Time3Amounts | null {
    if (this.closed) return null;
    const args = [kind, minutes, day, preCount, cadences] as const;
    const member = this.member.stepCard(...args);
    if (!member) return null;
    // Both books have the same owner, wrist evidence, local dates and maximum observed count.
    return { ...member, standard: this.standard.stepCard(...args)!.personal };
  }

  seal(asOf: string): SealReceipt {
    if (this.closed) return { reason: "already_sealed", credit: zero(), balance: this.balance };
    if (distance(localDate(asOf), this.monday) < 9) return { reason: "window_open", credit: zero(), balance: this.balance };
    const funded = this.funded, credit = zero();
    for (const mode of modes) {
      credit[mode] = [0, funded[mode][1] - this.paid[mode][1], funded[mode][2] - this.paid[mode][2]];
    }
    this.paid = funded;
    this.closed = true;
    return { reason: "sealed", credit, balance: this.balance };
  }
}

/** Closing receipt for an unsealed pin and its ordered persisted facts. The caller owns seal uniqueness. */
export function sealWeek(pin: PacedPin, facts: readonly Time3Fact[], asOf: string): SealReceipt {
  const week = new PacedWeek(pin);
  for (const fact of facts) week.admitFact(fact);
  return week.seal(asOf);
}

export function openWeek(pin: PacedPin): PacedWeek;
export function openWeek(pin: Pin): Week;
export function openWeek(pin: WeekPin): Week | PacedWeek;
export function openWeek(pin: WeekPin): Week | PacedWeek {
  return pin.version === "time-2" ? new Week(pin) : new PacedWeek(pin);
}
