import { factor } from "./daily";
import { model, publishedLogEffect, type Contribution, type FactorSwap, type Sex } from "./model";

const field = model.catalog.lifting;
const levels = field.curve.rows.map(row => row.value);
const rule = field.peer_comparison;

function frequencyCategory(daysPerWeek: number) {
  if (daysPerWeek === 0) return levels[0];
  return levels[1 + rule.active_thresholds.filter(cutoff => daysPerWeek >= cutoff).length];
}

export function liftingFactor(observed: number | string, unit: string, age: number, sex: Sex, mult: number, swap?: FactorSwap) {
  const value = swap?.key === "lifting" && swap.unit === unit ? swap.value : observed;
  const category = typeof value === "number" ? frequencyCategory(value) : value;
  const amount = publishedLogEffect(field, category, age, sex === "1" ? "male" : "female");
  if (amount === null) return null;
  return { ...factor("lifting", value, unit, 2, mult * amount, field.shrinkage, undefined, field.source),
    lifting_category: category };
}

export function chooseLifting(candidates: Record<string, Contribution | null | undefined>) {
  let best: Contribution | undefined;
  let bestRank = -1;
  for (const source of rule.priority) {
    const row = candidates[source];
    if (!row?.lifting_category) continue;
    const rank = levels.indexOf(row.lifting_category);
    if (!best || (rule.higher_frequency_wins && rank > bestRank)) {
      best = row;
      bestRank = rank;
    }
  }
  if (best && best === candidates.verified && best.confidence !== undefined && best.confidence < 1) {
    for (const source of rule.priority) {
      const row = candidates[source];
      if (row && row.years < best.years) best = row;
    }
  }
  return best;
}
