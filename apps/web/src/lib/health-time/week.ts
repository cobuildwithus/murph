import { isObject, day, distance, lookup, model, validSessionMinutes } from "../health-you/engine/model";
import { absoluteRun, ambulatory, combined, selectWorkout } from "./typed-workout";
import { familyYears, pricingProfile } from "./pricing";
import { qualify, validFactDose, type Rejection } from "./qualification";
import { bounded, catalog, classes, localDate, supportedCatalog, validatePin, type Action, type Amounts, type Days,
  type Dose, type Fact, type Family, type Mode, type Pin, type PacedPin, type Plan, type Slot } from "./types";

const modes = ["personal", "reference"] as const;
const families: Family[] = ["motion", "sleep", "food"];
const halfUp = (n: number) => Math.floor(n + 0.5);
const emptyAmounts = (): Amounts => ({ personal: [0, 0, 0], reference: [0, 0, 0] });
const emptyPeaks = () => ({ motion: 0, sleep: 0, food: 0 });
function difference(after: Amounts, before: Amounts) {
  const amounts = emptyAmounts();
  for (const mode of modes) {
    amounts[mode][1] = after[mode][1] - before[mode][1];
    amounts[mode][2] = after[mode][2] - before[mode][2];
  }
  return amounts;
}

function plannedSteps(m: Pin, day: string, dose: number): Dose | null {
  if (!["steps", "steps_zones"].includes(m.lane) || !m.step_provider || m.step_provider === "research_hip") return null;
  return Number.isInteger(dose) && bounded(dose, 1, model.policy.protocol.max_steps) ? { slot: "steps", day, dose } : null;
}

function plannedEffort(pin: PacedPin, plan: Plan): Dose | null {
  const capable = pin.version === "time-5" ? combined(pin) :
    pin.lane === "steps_zones" && Boolean(pin.zone_provider && pin.step_provider && pin.step_provider !== "research_hip");
  return pricedPlan(pin,plan,capable,plan.planned_zones);
}

function plannedPace(pin: PacedPin | undefined, plan: Plan): Dose | null {
  const scenario = plan.planned_run;
  if (pin?.version !== "time-5" || !combined(pin) || plan.kind !== "running" || !validSessionMinutes(plan.dose) ||
      "planned_zones" in plan || !isObject(scenario) || !pin.workout_providers?.includes(String(scenario.provider))) return null;
  const estimate = absoluteRun({ ...plan, moving_s: scenario.moving_s, distance_m: scenario.distance_m, segments: scenario.segments });
  return pricedPlan(pin,plan,true,estimate ? [estimate.mod,estimate.vig] : null);
}

function pricedPlan(pin: PacedPin,plan: Plan,capable: boolean,pair: unknown): Dose | null {
  const full = pin.lane === "zones";
  const zero: Dose = { slot: "zone", day: plan.day, dose: 0 };
  if (!pin.zones_ok || !(full || capable) || pair === null) return zero;
  if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(v => bounded(v,0,plan.dose)) || pair[0]+pair[1] > plan.dose+1e-6) return null;
  const [mod,vig] = pair;
  return { ...zero, dose: full || vig ? mod+2*vig : 0, overlap: full || !vig ? 0 : mod+vig };
}

interface State {
  days: Days;
  overlaps: Map<string, number>;
  peaks: Record<Mode, Record<Family, number>>;
  balance: Amounts;
}
export interface Receipt {
  reason: Rejection | "ok" | "no_increment";
  credit: Amounts;
  balance: Amounts;
}

/** Valid cadence samples for a step preview. Fewer than three fall back to the catalogue cadence. */
function cadenceSamples(cadences: unknown, fallback: number): number[] | null {
  const values = cadences ?? [];
  if (!Array.isArray(values) || values.length > 28 || !Array.from(values).every(v => bounded(v, 1, 300))) return null;
  return values.length >= 3 ? values : [fallback];
}

/** One time-2 Monday week, with admissions in commit order. */
export class Week {
  private readonly pin: Pin;
  private readonly profiles: Record<Mode, ReturnType<typeof pricingProfile>>;
  private readonly seen = new Set<string>();
  private readonly state: State = {
    overlaps: new Map(),
    days: { aerobic: new Map(), zone: new Map(), lift: new Map(), sauna: new Map(), steps: new Map(),
      activity: new Map(), sleep: new Map(), fibre: new Map(), onset_week: new Map(), sri_week: new Map() },
    peaks: { personal: emptyPeaks(), reference: emptyPeaks() }, balance: emptyAmounts(),
  };

  constructor(pin: Pin, private readonly effort?: PacedPin) {
    validatePin(pin);
    this.pin = structuredClone(pin);
    this.profiles = { personal: pricingProfile(this.pin, "personal"), reference: pricingProfile(this.pin, "reference") };
  }

  get balance(): Amounts {
    return structuredClone(this.state.balance);
  }

  hasSeen(id: unknown) { return typeof id === "string" && this.seen.has(id); }

  rejection(reason: Rejection): Receipt {
    return { reason, credit: emptyAmounts(), balance: this.balance };
  }

  /** Distinct dates before and after this dose, including an additional proof on an existing date. */
  dateCounts({ slot, day }: Dose) {
    const dates = this.state.days[slot];
    return { before: dates.size, after: dates.size + Number(!dates.has(day)) };
  }

  assess(a: Action): Rejection | Fact {
    if (typeof a.id !== "string" || !a.id.trim()) throw new Error("Missing canonical identity");
    if (this.effort?.version === "time-5" && (a.op === "workout" || ambulatory(a.kind)))
      return this.seen.has(a.id) ? "duplicate" : selectWorkout(this.effort,a);
    const date = localDate(a.day), received = localDate(a.received);
    if (this.seen.has(a.id)) return "duplicate";
    if (!bounded(distance(date, this.pin.week), 0, 6) || !bounded(distance(received, date), 0, 2)) return "outside_window";
    const qualified = qualify(this.pin, a, this.effort);
    if (typeof qualified === "string") return qualified;
    const { slot } = qualified;
    if (["sleep", "fibre", "onset_week", "sri_week"].includes(slot) && this.state.days[slot].has(date)) return "date_settled";
    if (slot === "steps" && this.pin.step_wear === "full" && a.full_wear !== true) return "wear_missing";
    return { ...qualified, day: date, id: a.id };
  }

  private fund(state: State, slot: Slot, date: string, dose: number, covered = 0) {
    const bucket = state.days[slot];
    if (slot === "zone" && this.effort) {
      const old = bucket.get(date) ?? 0;
      if (dose > old || (dose === old && covered < (state.overlaps.get(date) ?? 0))) state.overlaps.set(date, covered);
    }
    bucket.set(date, Math.max(bucket.get(date) ?? 0, dose));
    for (const mode of modes) {
      const profile = this.profiles[mode];
      const raw = familyYears(this.pin, state.days, profile, [...state.overlaps.values()].reduce((sum, v) => sum + v, 0));
      const peak = state.peaks[mode];
      for (const family of families) peak[family] = Math.max(peak[family], raw[family]);
      const total = peak.motion + peak.sleep + peak.food;
      const [, previous, high] = state.balance[mode];
      const estimate = halfUp(total * profile.rate);
      state.balance[mode] = [0, estimate, Math.max(halfUp(total * profile.high), high + estimate - previous)];
    }
  }

  apply(action: Action, checkFact?: (fact: Fact) => Rejection | null): Receipt {
    const fact = this.assess(action);
    if (typeof fact === "string") return this.rejection(fact);
    const rejected = checkFact?.(fact);
    if (rejected) return this.rejection(rejected);
    const credit = this.admitFact(fact);
    return { reason: modes.some(k => credit[k][2] > 0) ? "ok" : "no_increment", credit, balance: this.balance };
  }

  /** Apply an already qualified fact to this valuation, including zero-increment admissions. */
  admitFact(fact: Fact): Amounts {
    if (!fact || typeof fact.id !== "string" || !fact.id.trim() || this.seen.has(fact.id) ||
      !fact.day || day(fact.day) !== fact.day || !bounded(distance(fact.day, this.pin.week), 0, 6) ||
      (fact.overlap !== undefined && (!this.effort || fact.slot !== "zone" && fact.overlap !== 0 || !bounded(fact.overlap, 0, fact.dose))) || !validFactDose(fact)) throw new Error("Invalid stored fact");
    if (["onset_week", "sri_week"].includes(fact.slot) &&
      (fact.slot !== this.pin.timing_owner || distance(fact.day, this.pin.week) !== 6))
      throw new Error("Invalid stored timing fact");
    if (["sleep", "fibre", "onset_week", "sri_week"].includes(fact.slot) && this.state.days[fact.slot].has(fact.day))
      throw new Error("Repeated date in stored facts");
    const before = this.balance;
    this.fund(this.state, fact.slot, fact.day, fact.dose, fact.overlap);
    this.seen.add(fact.id);
    return difference(this.state.balance, before);
  }

  previewFact({ slot, day, dose, overlap }: Dose): Amounts {
    const scratch = structuredClone(this.state);
    this.fund(scratch, slot, day, dose, overlap);
    return difference(scratch.balance, this.state.balance);
  }

  planDose(plan: Plan): Dose | "step_card" | null {
    const m = this.pin, { kind, dose } = plan;
    const date = localDate(plan.day);
    if (!supportedCatalog(plan) || !m.eligible || !m.movement_ok || plan.eligible_on_day !== true || !bounded(distance(date, m.week), 0, 6)) return null;
    if ("planned_run" in plan) return plannedPace(this.effort,plan);
    const rule = classes.get(kind)?.rule;
    let slot: Slot, value: number;
    if (rule === "steps") return plannedSteps(m,date,dose);
    if (rule === "lift" || rule === "bodyweight") {
      if (dose !== 1 || plan.assessment || plan.strength_purpose === false) return null;
      slot = "lift";
      value = 1;
    } else if (lookup(catalog.recorder_kmh, kind) && validSessionMinutes(dose)) {
      return this.planSession(plan);
    } else return null;
    return { slot, day: date, dose: value };
  }

  private planSession(plan: Plan): Dose | "step_card" | null {
    const m = this.pin, { kind, dose } = plan;
    if (this.effort && ambulatory(kind) && m.lane !== "sessions" && (kind === "running" || "planned_zones" in plan))
      return plannedEffort(this.effort,plan);
    if ((m.lane === "steps" || m.lane === "steps_zones") && lookup(catalog.preview_steps_per_minute, kind))
      return "step_card";
    if (m.lane !== "sessions" && m.lane !== "steps") return null;
    return { slot: "aerobic", day: plan.day, dose: lookup(model.daily.workout_proxy, kind)! * dose };
  }

  estimate(plan: Plan): Amounts | null {
    if (this.hasSeen(plan.id)) return supportedCatalog(plan) ? emptyAmounts() : null;
    const dose = this.planDose(plan);
    if (dose === "step_card") return this.stepCard(plan.kind, plan.dose, plan.day, plan.pre_count, plan.cadences);
    return dose && this.previewFact(dose);
  }

  stepCard(kind: string, minutes: number, date: string, preCount: unknown, cadences?: unknown): Amounts | null {
    const m = this.pin, fallback = lookup(catalog.preview_steps_per_minute, kind);
    const max = model.policy.protocol.max_steps;
    const day = localDate(date);
    if (fallback === undefined || (m.lane !== "steps" && m.lane !== "steps_zones") || !m.eligible || !m.movement_ok ||
      !m.step_provider || m.step_provider === "research_hip" || !bounded(distance(day, m.week), 0, 6) ||
      !validSessionMinutes(minutes) || !Number.isInteger(preCount) || !bounded(preCount, this.state.days.steps.get(day) ?? 0, max)) return null;
    const samples = cadenceSamples(cadences, fallback);
    if (!samples) return null;
    const base = structuredClone(this.state);
    this.fund(base, "steps", day, preCount);
    const sum = emptyAmounts();
    for (const cadence of samples) {
      const projected = structuredClone(base);
      this.fund(projected, "steps", day, Math.min(max, preCount + halfUp(minutes * cadence)));
      const credit = difference(projected.balance, base.balance);
      for (const mode of modes) {
        sum[mode][1] += credit[mode][1];
        sum[mode][2] += credit[mode][2];
      }
    }
    for (const mode of modes) {
      const [, estimate, high] = sum[mode];
      sum[mode] = [0, halfUp(estimate / samples.length), halfUp(high / samples.length)];
    }
    return sum;
  }
}
