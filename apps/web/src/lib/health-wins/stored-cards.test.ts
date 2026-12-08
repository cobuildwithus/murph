import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { freezeHealthSelections, prepareHealthCandidates, type FrozenHealthCard } from "./card-options";
import { openHealthPostCards, sealHealthTexts } from "./crypto";
import { generateHealthWins } from "./engine";
import { isMeasure, measures } from "./engine/measures";
import { isMetric, metricInfo } from "./engine/metrics";
import type { CardSpec } from "./engine/types";
import { parseStoredCard, upgradeStoredSpec } from "./stored-cards";

const cards: CardSpec[] = JSON.parse(readFileSync(new URL("./engine/fixtures/cards.golden.json", import.meta.url), "utf8"));
const percentile = cards.find(card => card.kind === "percentile")!;

function expectRestored(spec: FrozenHealthCard["spec"]) {
  const current = { ...spec, id: "fixture-opaque-card" };
  const old = { ...current };
  if ("measure" in old) delete old.measure;
  const upgraded = upgradeStoredSpec(old);
  expect(upgraded).toEqual(current);
  expect(upgradeStoredSpec(upgraded)).toEqual(upgraded);
  expect(upgradeStoredSpec(current)).toBe(current);
  expect(old).not.toHaveProperty("measure");
}

it.each(cards)("restores the old $id spec and its published variants without changing frozen content", card => {
  expectRestored(card);
  const [candidate] = prepareHealthCandidates("fixture-owner", [card]);
  for (const display of [candidate, candidate.kilometers, candidate.miles, candidate.meters]) {
    for (const variant of display?.variants ?? []) {
      if (variant.spec) expectRestored(variant.spec);
    }
  }
});

it("restores distance totals and records in miles and kilometers, leaving cumulative cards unchanged", () => {
  const daily = ["01", "02", "03", "04", "05", "06"].flatMap(month => Array.from({ length: 16 }, (_, i) => ({
    metric: "distance_km" as const, provider: "apple", date: `2039-${month}-${String(i + 1).padStart(2, "0")}`,
    value: month === "06" ? 6 : 3,
  })));
  const detected = generateHealthWins({ member: { today: "2039-06-20", age: null, sex: null, wearableProvider: null }, daily });
  for (const kind of ["best_month", "personal_record", "cumulative"] as const) {
    const card = detected.find(card => card.kind === kind)!;
    expect(card.title.measure).toBe("miles on foot");
    const [candidate] = prepareHealthCandidates("fixture-owner", [card]);
    expect(candidate.kilometers?.variants[0].spec.title.measure).toBe("km on foot");
    expectRestored(candidate.variants[0].spec);
    expectRestored(candidate.kilometers!.variants[0].spec);
  }
});

it("maps every engine label to exactly one measure", () => {
  const names = Object.keys(measures).filter(isMeasure);
  const labels = names.map(measure => isMetric(measure) ? metricInfo(measure).label : measures[measure].label);
  expect(new Set(labels).size).toBe(names.length);
  for (const [i, measure] of names.entries()) {
    const old = { ...percentile, id: "fixture-opaque-card", title: { ...percentile.title, measure: labels[i] } };
    delete old.measure;
    expect(upgradeStoredSpec(old)).toEqual({ ...old, measure });
  }
});

it("does not restore a hidden card's measure even when its title names one", () => {
  const old = { ...percentile, id: "fixture-opaque-card" };
  delete old.measure;
  const hidden: FrozenHealthCard["spec"] = { ...old, chart: { type: "hidden" }, share: { caption_tips: [] } };
  expect(upgradeStoredSpec(hidden)).toBe(hidden);
  expect(upgradeStoredSpec(hidden)).not.toHaveProperty("measure");
});

it.each(["g protein", "30 g+ fiber", "Unknown fixture label", "RHR ", "rhr", ""])("leaves an unsupported label unchanged: %s", label => {
  const old = { ...percentile, id: "fixture-opaque-card", title: { ...percentile.title, measure: label } };
  delete old.measure;
  expect(upgradeStoredSpec(old)).toBe(old);
});

it.each(cards.filter(card => !["percentile", "trend_change", "best_month", "personal_record", "lab_change", "lab_range", "streak", "threshold_count"].includes(card.kind)))(
  "leaves an excluded $kind card unchanged even when its title names a measure", card => {
    const old = { ...card, id: "fixture-opaque-card", title: { ...card.title, measure: "sleep" } };
    expect(upgradeStoredSpec(old)).toBe(old);
  },
);

it("leaves a stored card with no title unchanged", () => {
  expect(parseStoredCard(JSON.stringify({ id: "fixture-card", specRevision: "saved",
    spec: { kind: "percentile", id: "fixture-opaque-card", chart: percentile.chart } })))
    .toEqual({ id: "fixture-card", specRevision: "saved", spec: { kind: "percentile", id: "fixture-opaque-card", chart: percentile.chart } });
});

it("reads frozen experiment bars, preserves posted dots and hides them with the numbers", () => {
  const legacy = cards.find(card => card.kind === "experiment_result")!;
  const frozen = { id: "fixture-selection", specRevision: "saved", spec: legacy };
  expect(parseStoredCard(JSON.stringify(frozen))).toEqual(frozen);
  const [before, during] = legacy.chart.series;
  expect(before).not.toHaveProperty("values");
  expect(during).not.toHaveProperty("values");
  const candidates = prepareHealthCandidates("fixture-owner", [{ ...legacy, chart: { ...legacy.chart, series: [
    { ...before, values: [72, 76] }, { ...during, values: [75, 80] },
  ] } }]);
  const selection = { candidateId: candidates[0].id, option: "original" } as const;
  const offered = candidates[0].variants[0];
  const existing = { id: selection.candidateId, specRevision: offered.specRevision, spec: offered.spec };
  const [bars] = freezeHealthSelections(candidates, [{ ...selection, showsExperimentNightlyValues: false }]);
  expect(bars.spec.chart).toEqual(legacy.chart);
  expect(parseStoredCard(JSON.stringify(existing))).toEqual(existing);
  expect(existing.spec.chart).toMatchObject({ series: [{ values: [72, 76] }, { values: [75, 80] }] });
  for (const showsExperimentNightlyValues of [false, true]) {
    const [hidden] = freezeHealthSelections(candidates, [{ ...selection, option: "hide_numbers", showsExperimentNightlyValues }]);
    expect(parseStoredCard(JSON.stringify(hidden))?.spec.chart).toEqual({ type: "hidden" });
  }
});

it("leaves an existing measure and the stored revision intact", () => {
  const frozen = { id: "fixture-selection", specRevision: "stored-selection-revision", spec: percentile };
  expect(parseStoredCard(JSON.stringify(frozen))).toEqual(frozen);
  expect(upgradeStoredSpec({ ...percentile, measure: "steps" })).toEqual({ ...percentile, measure: "steps" });
});

it("recovers a missing measure from a published card while preserving its opaque ID and revision", () => {
  const candidates = prepareHealthCandidates("fixture-owner", [percentile]);
  const [frozen] = freezeHealthSelections(candidates, [{ candidateId: candidates[0].id, option: "original" }]);
  expect(frozen.spec.id).not.toBe(percentile.id);
  if ("measure" in frozen.spec) delete frozen.spec.measure;
  expect(parseStoredCard(JSON.stringify(frozen))).toEqual({ ...frozen, spec: { ...percentile, id: frozen.spec.id } });
});

it.each(["{", "null", "[]", "{}", '{"id":"card"}', '{"id":"card","specRevision":"saved","spec":{}}'])(
  "returns null for an unreadable stored card: %s", text => {
    expect(parseStoredCard(text)).toBeNull();
  },
);

it("opens old sealed cards with their original revisions and rejects malformed cards", async () => {
  const current = { ...percentile, id: "fixture-opaque-card" };
  const old = { ...current };
  delete old.measure;
  const frozen = { id: "fixture-selection", specRevision: "stored-selection-revision", spec: old };
  const target = { memberId: "fixture-owner", table: "health_post", rowId: "fixture-post", field: "card:0" } as const;
  const encrypted = await sealHealthTexts([{ ...target, value: JSON.stringify(frozen) }]);
  expect(await openHealthPostCards(target.memberId, target.rowId, encrypted)).toEqual([{ ...frozen, spec: current }]);
  const invalid = await sealHealthTexts([{ ...target, value: "{}" }]);
  await expect(openHealthPostCards(target.memberId, target.rowId, invalid)).rejects.toThrow("Invalid stored health card.");
});
