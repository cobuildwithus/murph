/**
 * Read stored cards through ordered, pure, idempotent upgrades. A step uses only
 * what the card holds: it may reshape or relabel, never re-measure member data.
 * When a card's format changes, add a step here and a test with an old card.
 * Add a stored format version here when a change cannot be detected from the
 * card's shape. Keep specRevision as stored; it records the selection at posting.
 */
import type { FrozenHealthCard } from "./card-options";
import { isMeasure, measures } from "./engine/measures";
import { isMetric, metricInfo } from "./engine/metrics";
import type { CardKind, Measure } from "./engine/types";

type StoredSpec = FrozenHealthCard["spec"];

const measuredKinds = new Set<CardKind>([
  "percentile", "trend_change", "best_month", "personal_record", "lab_change", "lab_range", "streak", "threshold_count",
]);
const measureLabels: [string, Measure][] = [
  ...Object.keys(measures).filter(isMeasure).map((measure): [string, Measure] => [
    isMetric(measure) ? metricInfo(measure).label : measures[measure].label, measure,
  ]),
  ["8+ hours", "sleep_total_min"],
  ["miles on foot", "distance_km"],
  ["km on foot", "distance_km"],
];
const measuresByLabel = new Map<string, Measure | null>();
for (const [label, measure] of measureLabels) {
  const previous = measuresByLabel.get(label);
  measuresByLabel.set(label, previous === undefined || previous === measure ? measure : null);
}

function measureFromTitle(spec: StoredSpec): StoredSpec {
  if (spec.chart.type === "hidden" || ("measure" in spec && spec.measure !== undefined) || !measuredKinds.has(spec.kind)) return spec;
  const measure = measuresByLabel.get(spec.title?.measure);
  return measure ? { ...spec, measure } : spec;
}

const upgrades = [measureFromTitle];

export function upgradeStoredSpec(spec: StoredSpec): StoredSpec {
  return upgrades.reduce((current, upgrade) => upgrade(current), spec);
}

export function parseStoredCard(text: string): FrozenHealthCard | null {
  let card: FrozenHealthCard;
  try {
    card = JSON.parse(text) as FrozenHealthCard;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (typeof card?.id !== "string" || typeof card.specRevision !== "string" || !card.spec?.chart) return null;
  return { ...card, spec: upgradeStoredSpec(card.spec) };
}
