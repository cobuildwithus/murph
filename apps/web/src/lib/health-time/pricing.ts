import { activityQuality, contrast, device, dose, interp, model, scale, shrink, stepsZoneCap, sumYears } from "../health-you/engine/model";
import { sleepLog } from "../health-you/engine/observations";
import { projectionWeight, transportFor } from "../health-you/engine/projection";
import { riskAtHorizon } from "../health-you/engine/report";
import { sessionFactor } from "../health-you/engine/workouts";
import { classes, type Days, type Frequency, type Mode, type Pin } from "./types";

const daily = model.daily;
const frequencies: Frequency[] = ["aerobic", "zone", "sauna", "lift"];
const motion = ["steps", "zone", "aerobic", "activity", "lift", "sauna"] as const;
const ceilings: Record<Frequency, number> = {
  aerobic: daily.aerobic_minutes.at(-1)!,
  zone: 7 * model.dose_curves.mvpa_device.rows.at(-1)!.value,
  sauna: model.catalog.sauna.curve.rows.at(-1)!.value,
  lift: model.catalog.lifting.peer_comparison.active_thresholds.at(-1)!,
};

// Beyond these doses both sides of the pace overlap, or the sessions tariff, are capped.
export const runCurveMinutes = (lane: Pin["lane"]) => lane === "sessions"
  ? ceilings.aerobic / model.daily.workout_proxy.running : ceilings.zone;

function remainingYears(m: Pin, gap: number, coverage: number, panel: number, stop: number) {
  let elapsed = 0, survival = 1, area = 0;
  while (m.age + elapsed < stop) {
    const age = m.age + elapsed;
    const span = Math.min(1, stop - m.age - elapsed);
    const risk = riskAtHorizon(age + gap, m.sex, model.reference.years.at(-1)!, span, age, coverage, panel);
    const following = survival * (1 - risk);
    area += span * (survival + following) / 2;
    survival = following;
    elapsed += span;
  }
  return area;
}

export function pricingProfile(m: Pin, mode: Mode) {
  const personal = mode === "personal";
  const gap = personal ? m.gap : 0, coverage = personal ? m.coverage : 0, panel = personal ? m.panel : 0;
  function exchange(stop: number) {
    const alive = remainingYears(m, gap, coverage, panel, stop);
    const worse = remainingYears(m, gap + 1, coverage, panel, stop);
    return 604800 * (alive - worse) / alive;
  }
  const middle = exchange(90), upper = Math.max(middle, exchange(110));
  const estimate = m.setting === "conservative" ? exchange(m.age + 3) : m.setting === "generous" ? upper : middle;
  const minutes = interp(m.age, model.knots, model.ref.activity.ref[m.sex].map(r => r.q[2]));
  return { rate: estimate, high: Math.max(estimate, upper), reserve: personal ? m.reserve : {},
    history: { aerobic: minutes, zone: minutes, sauna: 0, lift: 0, ...(personal ? m.history : {}) } };
}

const activityBenefit = (minutes: number) => activityQuality * (dose("mvpa_device", 0) - dose("mvpa_device", minutes));

function weeklyShare(m: Pin, slot: Frequency, total: number, history: number, covered = 0) {
  const q = Math.min(total, ceilings[slot]), h = Math.min(history, ceilings[slot]);
  function curve(value: number) {
    if (slot === "zone") return model.projection.zone_quality * activityBenefit(value / 7);
    return -(sessionFactor(slot === "lift" ? "lifting" : slot, value, m.age, m.sex, 1)?.years ?? 0);
  }
  if (slot === "sauna") return curve(q);
  const weeks = daily.workout_weeks;
  const base = Math.min(covered, ceilings[slot]);
  const pieces = Array.from({ length: weeks }, (_, k) => curve((k * h + q) / weeks) - curve((k * h + base) / weeks));
  return Math.max(0, Math.min(curve(q) - (base ? curve(base) : 0), sumYears(pieces)));
}

export function familyYears(m: Pin, days: Days, profile: ReturnType<typeof pricingProfile>, overlap = 0) {
  const logs = { steps: 0, zone: 0, aerobic: 0, activity: 0, lift: 0, sauna: 0 };
  for (const slot of frequencies)
    logs[slot] = weeklyShare(m, slot, sumYears([...days[slot].values()]), profile.history[slot], slot === "zone" ? overlap : 0);

  const currentScale = model.policy.years_per_published_log_unit * scale(m.age);
  const base = device("steps", 0, m.age, m.sex);
  for (const count of days.steps.values()) {
    const row = device("steps", count / daily.watch_count_ratio, m.age, m.sex);
    if (base && row)
      logs.steps += Math.max(0, (m.step_wear === "full" ? base.years : 0) - row.years) / (7 * currentScale);
  }
  logs.activity = sumYears([...days.activity.values()].map(activityBenefit)) / 7;
  function limit(slots: readonly (keyof typeof logs)[], cap: number) {
    const used = sumYears(slots.map(s => logs[s]));
    if (used > cap) for (const slot of slots) logs[slot] *= cap / used;
  }
  const reserve = profile.reserve;
  if (m.lane === "steps_zones" || overlap > 0) limit(["steps", "zone"], stepsZoneCap);
  limit(motion, Math.max(0, model.conditioning_cap - (reserve.motion ?? 0)));

  const weight = projectionWeight(m.age);
  function years(key: string) {
    return model.policy.years_per_published_log_unit * model.strength *
      ((1 - weight) * shrink(m.age) + weight * transportFor(key));
  }
  const factors = { steps: "steps", zone: "zone_intensity", aerobic: "aerobic", activity: "hip_minutes", lift: "lifting", sauna: "sauna" };
  const duration = sumYears([...days.sleep.values()].map(h => Math.max(0, -sleepLog(h)))) / 7;
  const owner = m.timing_owner;
  const timing = owner ? sumYears([...days[owner].values()]) : 0;
  const sleepCap = Math.max(0, daily.sleep_cap - (reserve.sleep ?? 0));
  const sleepShare = duration + timing ? Math.min(1, sleepCap / (duration + timing)) : 0;
  const fibre = sumYears([...days.fibre.values()].map(g => Math.max(0, -daily.meal_quality * contrast(model.catalog.fibre, g)!))) / 7;
  return {
    motion: sumYears(motion.map(s => logs[s] * years(factors[s]))),
    sleep: sleepShare * (duration * years("sleep") + (owner ? timing * years(classes.get(owner)!.factor) : 0)),
    food: Math.min(fibre, Math.max(0, daily.food_cap - (reserve.food ?? 0))) * years("meal_fibre"),
  };
}
