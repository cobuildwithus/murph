import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { initializeVault, upsertGoal } from "@murphai/core";
import { goalMetricTargetSchema } from "@murphai/contracts";
import { onTestFinished, test } from "vitest";

import {
  createVaultReadModel,
  extractMetricPointsFromCanonicalEntities,
  listCanonicalObservationMetricEntries,
  listMetricPoints,
  lookupEntityById,
  readVault,
  resolveCanonicalEntityInFamily,
  readVaultRawTolerant,
  rebuildQueryProjection,
  summarizeWearableActivityRuntime,
} from "../src/index.ts";
import { createBrowserVaultReplica } from "../src/browser-replica/build.ts";
import { readBrowserVaultReplicaSource } from "../src/browser-replica/source.ts";
import { readExperimentQuerySource } from "../src/experiment-query-source.ts";
import { buildMetricProjection } from "../src/metrics/projection.ts";
import { buildWearableSummaryProjectionFromDataset } from "../src/projection/wearable-summary-projector.ts";
import { collectWearableDataset, dropJunctionTimeseriesTotalsBesideActivitySummary } from "../src/wearables/candidates.ts";
import { excludeShadowedAppleHealthStreams } from "../src/wearables/observation.ts";
import type { WearableMetricCandidate } from "../src/wearables/types.ts";

// A source's steps timeseries also yields a day total: one device's samples
// summed over a UTC day. It stands in for a day with no activity summary from
// that source; beside the summary it is a partial copy, not a second opinion.

const date = "2026-05-03";

function candidate(
  source: string,
  resource: string,
  value: number,
  overrides: Partial<WearableMetricCandidate> = {},
): WearableMetricCandidate {
  const candidateId = `junction:${source}:${resource}:${value}`;
  return {
    candidateId,
    dataOrigin: { version: 1, aggregatorProvider: "junction", sourceProviderSlug: source, sourceType: "watch" },
    date,
    externalRef: {
      facet: "daily-steps",
      resourceId: `${source}-${resource}-${value}`,
      resourceType: `junction-${source}-${resource}`,
      system: "junction",
      version: null,
    },
    metric: "steps",
    occurredAt: `${date}T00:00:00.000Z`,
    paths: [`/virtual/${candidateId}.jsonl`],
    provider: "junction",
    recordedAt: `${date}T20:00:00.000Z`,
    recordIds: [candidateId],
    sourceFamily: "event",
    sourceKind: "observation:daily-steps",
    title: null,
    unit: "count",
    value,
    ...overrides,
  };
}

const kept = (...candidates: WearableMetricCandidate[]) =>
  dropJunctionTimeseriesTotalsBesideActivitySummary(candidates).candidates.map((entry) => entry.value);

test("a source's timeseries day total is dropped beside its own activity summary", () => {
  assert.deepEqual(kept(
    candidate("apple-health-kit", "activity", 7_700),
    candidate("apple-health-kit", "steps", 4_100),
    candidate("apple-health-kit", "steps", 900),
  ), [7_700]);
});

test("a dropped total's raw record is named for metric-point suppression", () => {
  const watch = candidate("apple-health-kit", "steps", 4_100);
  const floors = candidate("apple-health-kit", "floors-climbed", 2, { metric: "floorsClimbed" });
  const { suppressionEvidence } = dropJunctionTimeseriesTotalsBesideActivitySummary([
    candidate("apple-health-kit", "activity", 7_700),
    candidate("apple-health-kit", "activity", 9, { metric: "floorsClimbed" }),
    watch,
    floors,
    candidate("whoop-v2", "steps", 3_000),
  ]);

  assert.deepEqual(suppressionEvidence, [
    { date, metricKey: "steps", recordIds: watch.recordIds },
    { date, metricKey: "floors-climbed", recordIds: floors.recordIds },
  ]);
});

test("the timeseries day total stands in when the source sent no activity summary", () => {
  assert.deepEqual(kept(candidate("apple-health-kit", "steps", 4_100)), [4_100]);
});

test("another source's activity summary does not remove it", () => {
  assert.deepEqual(kept(
    candidate("whoop-v2", "activity", 4_500),
    candidate("apple-health-kit", "steps", 4_100),
  ), [4_500, 4_100]);
});

test("a summary for another day or another metric does not remove it", () => {
  assert.deepEqual(kept(
    candidate("apple-health-kit", "activity", 7_700, { date: "2026-05-04" }),
    candidate("apple-health-kit", "activity", 3, { metric: "floorsClimbed" }),
    candidate("apple-health-kit", "steps", 4_100),
  ), [7_700, 3, 4_100]);
});

test("records that are not that source's steps, distance or floors timeseries stay", () => {
  assert.deepEqual(kept(
    candidate("apple-health-kit", "activity", 7_700),
    candidate("apple-health-kit", "workout-distance", 5),
    candidate("apple-health-kit", "sleep", 6),
    candidate("apple-health-kit", "steps", 7, { sourceFamily: "sample" }),
    candidate("apple-health-kit", "steps", 8, { dataOrigin: null }),
  ), [7_700, 5, 6, 7, 8]);
});

const streamMetrics = {
  steps: ["daily-steps", "count"],
  distance: ["distance-km", "km"],
  "floors-climbed": ["floors-climbed", "count"],
  "calories-active": ["active-calories", "kcal"],
  "calories-basal": ["basal-calories", "kcal"],
  activity: ["daily-steps", "count"],
} as const;

function observation(
  resource: keyof typeof streamMetrics, sourceType: string, value: number,
  dayKey: string, time: string, provider = "apple-health-kit",
) {
  const [metric, unit] = streamMetrics[resource];
  const id = `evt_${provider}_${resource}_${sourceType}_${dayKey}_${value}`;
  return {
    schemaVersion: "murph.event.v1", kind: "observation", id, dayKey,
    occurredAt: `${dayKey}T${time}Z`, recordedAt: `${dayKey}T${time}Z`,
    metric, value, unit, source: "device", timeZone: "UTC", title: "Activity reading",
    observationGrain: resource === "calories-active" ? "derived_fact" : "summary",
    externalRef: { system: "junction", resourceType: `junction-${provider.replace(/_/gu, "-")}-${resource}`, resourceId: id, facet: metric },
    dataOrigin: { version: 1, aggregatorProvider: "junction", sourceProviderSlug: provider, sourceType },
  };
}

async function eventLedger() {
  const root = await mkdtemp(path.join(os.tmpdir(), "query-apple-streams-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "ledger/events/2026/2026-05.jsonl");
  await mkdir(path.dirname(file), { recursive: true });
  return { root, file, write: (rows: readonly object[]) =>
    writeFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n") };
}

test("the stored projection keeps one steps candidate and one steps point when a source has both", async () => {
  const ledger = await eventLedger();
  const fallbackDate = "2026-05-04";
  await ledger.write([
    observation("activity", "multiple_sources", 7_700, date, "22:00:00"),
    observation("steps", "watch", 4_100, date, "22:00:00"),
    observation("steps", "phone", 900, date, "22:00:00"),
    observation("steps", "watch", 3_300, fallbackDate, "22:00:00"),
  ]);
  await rebuildQueryProjection(ledger.root);
  const [summary] = await summarizeWearableActivityRuntime(ledger.root, { date });
  assert.equal(summary?.steps.selection.value, 7_700);
  assert.equal(summary?.steps.confidence.candidateCount, 1);

  const points = await listMetricPoints(ledger.root, { metricKey: "steps" });
  const valuesOn = (day: string) => points.filter(point => point.effectiveDate.slice(0, 10) === day).map(point => point.value);
  assert.deepEqual(valuesOn(date), [7_700]);
  assert.deepEqual(valuesOn(fallbackDate), [3_300]);
});

test("later, lower watch and phone counts leave the combined Apple Health steps in place", async () => {
  const ledger = await eventLedger();
  await ledger.write([
    observation("steps", "multiple_sources", 8_126, date, "18:15:00"),
    observation("steps", "watch", 6_342, date, "19:11:00"),
    observation("steps", "phone", 3_286, date, "20:34:00"),
  ]);
  const [day] = await summarizeWearableActivityRuntime(ledger.root, { date });
  assert.equal(day?.steps.selection.value, 8_126);
  assert.equal(day?.steps.confidence.candidateCount, 1);
  assert.deepEqual((await listMetricPoints(ledger.root, { metricKey: "steps" })).map(point => point.value), [8_126]);
});

async function projections(root: string) {
  const vault = await readVaultRawTolerant(root);
  const dataset = collectWearableDataset(vault, {});
  const browser = await readBrowserVaultReplicaSource(root);
  const experiments = await readExperimentQuerySource(root);
  const { metricRows, metricSelectionRows, metricGoalProgressRows, sourceHealthRows, assistantSummary } = await createBrowserVaultReplica({
    ...browser, generatedAt: "2026-05-10T12:00:00Z", sourceBundleHash: "b".repeat(64),
  });
  return {
    dataset, summaries: buildWearableSummaryProjectionFromDataset(dataset),
    canonicalPoints: extractMetricPointsFromCanonicalEntities(vault.entities),
    metrics: buildMetricProjection(vault, { wearableDataset: dataset }),
    stored: await listMetricPoints(root, { limit: null }),
    experiments: experiments.listMetricPoints([{ limit: null }]),
    replica: { metricRows, metricSelectionRows, metricGoalProgressRows, sourceHealthRows, assistantSummary },
  };
}

test.each([6_271, 0, 1_037_251])("adding individual streams leaves the full projection equal with merged steps %i", async mergedSteps => {
  const ledger = await eventLedger();
  await initializeVault({ vaultRoot: ledger.root });
  await upsertGoal({
    vaultRoot: ledger.root, title: "Daily movement", status: "active", horizon: "ongoing",
    window: { startAt: date }, metricTargets: [goalMetricTargetSchema.parse({
      targetId: "daily-steps", kind: "metric", metricKey: "steps", comparator: ">=", value: 5_216, unit: "count",
    })],
  });

  const deviceOnlyDay = "2026-05-07";
  const secondDay = "2026-05-08";
  const base = [
    observation("activity", "multiple_sources", 7_153, date, "15:43:00"),
    observation("activity", "watch", 3_017, date, "14:26:00", "health-connect"),
    observation("steps", "phone", 1_813, date, "19:12:00", "health-connect"),
    observation("steps", "multiple_sources", 5_827, secondDay, "13:20:00", "health-connect"),
    observation("steps", "watch", 4_106, secondDay, "18:12:00", "health-connect"),
    observation("steps", "watch", 2_351, deviceOnlyDay, "08:27:00"),
    observation("steps", "phone", 1_216, deviceOnlyDay, "16:47:00"),
    observation("distance", "watch", 4, deviceOnlyDay, "17:00:00"),
    observation("floors-climbed", "watch", 8, deviceOnlyDay, "17:00:00"),
    observation("calories-active", "watch", 87, deviceOnlyDay, "18:44:00"),
    observation("calories-basal", "phone", 936, deviceOnlyDay, "20:10:00"),
    observation("calories-active", "multiple-sources", 21, secondDay, "07:20:00"),
  ];
  const additions = [];
  for (const day of [date, secondDay]) {
    for (const resource of ["steps", "distance", "floors-climbed", "calories-active", "calories-basal"] as const) {
      const total = resource === "steps" ? mergedSteps : 32;
      base.push(observation(resource, "multiple_sources", total, day, "12:00:00"));
      for (const [type, value, time] of [
        ["phone", 6, "17:27:00"], ["watch", 9_236, "08:34:00"], ["app", total, "12:00:00"],
        ["unknown", 0, "bad-clock"], ["", 1_113_271, "20:13:00"], ["watch", 10_247, "21:42:00"],
      ] as const) {
        const row = observation(resource, type, value, day, time);
        additions.push({
          ...row,
          occurredAt: type === "app" ? "2026-05-09T00:09:00Z" : row.occurredAt,
          recordedAt: type === "phone" ? "2026-05-09T06:16:00Z" : row.recordedAt,
        });
      }
    }
  }
  // A combined steps stream cannot hide an individual distance stream on the same day.
  base.push(observation("steps", "multiple_sources", 4_372, "2026-05-06", "09:32:00"),
    observation("distance", "phone", 11, "2026-05-06", "11:45:00"));

  await ledger.write(base);
  const before = await projections(ledger.root);
  assert.equal(before.replica.metricGoalProgressRows.length, 1);
  assert.equal(before.dataset.metricCandidates.filter(row => row.date === deviceOnlyDay && row.metric === "steps").length, 2);
  assert.deepEqual(before.stored.filter(point => point.effectiveDate === deviceOnlyDay)
    .map(point => [point.metricKey, point.value]).sort(), [
    ["active-calories", 87], ["basal-calories", 936], ["distance-km", 4], ["floors-climbed", 8], ["steps", 1_216],
  ]);
  const middle = Math.floor(additions.length / 2);
  await ledger.write([...additions.slice(0, middle), ...base, ...additions.slice(middle).reverse()]);
  assert.deepEqual(await projections(ledger.root), before);
  assert.equal((await readFile(ledger.file, "utf8")).trimEnd().split("\n").length, base.length + additions.length);
});

test.each(["apple_health", "apple_healthkit", "apple-health-kit"])("%s derives steps from the combined stream and preserves exact-ID reads", async provider => {
  const ledger = await eventLedger();
  const merged = observation("steps", "multiple_sources", 5_872, date, "13:05:00", provider);
  const watch = { ...observation("steps", "watch", 2_461, date, "18:22:00", provider), id: "evt_watch58", visibility: "display" };
  await ledger.write([watch, merged]);
  const [day] = await summarizeWearableActivityRuntime(ledger.root, { date });
  assert.equal(day?.steps.selection.value, merged.value);
  assert.equal(day?.steps.confidence.candidateCount, 1);
  const raw = await readVaultRawTolerant(ledger.root);
  assert.deepEqual(extractMetricPointsFromCanonicalEntities(raw.events).map(point => point.value), [merged.value]);
  assert.deepEqual((await listCanonicalObservationMetricEntries(ledger.root, { metrics: ["steps"], limit: null }))
    .map(entry => entry.value), [merged.value]);
  assert.equal(lookupEntityById(raw, watch.id)?.attributes.value, watch.value);
  assert.equal(lookupEntityById(await readVault(ledger.root), watch.id)?.attributes.value, watch.value);
  assert.equal((await resolveCanonicalEntityInFamily(ledger.root, "event", watch.id))?.attributes.value, watch.value);
});

test("a legacy combined steps sample shadows an individual observation across Apple Health aliases", async () => {
  const ledger = await eventLedger();
  const combined = observation("steps", "multiple_sources", 4_751, date, "09:31:00", "apple_health");
  const device = observation("steps", "watch", 7_312, date, "19:22:00", "apple_healthkit");
  await ledger.write([combined, device]);
  const raw = await readVaultRawTolerant(ledger.root);
  const [event, watch] = raw.events;
  const { dayKey: _dayKey, ...attributes } = event.attributes;
  const sample = { ...event, family: "sample" as const, kind: "sample", stream: "steps", attributes };
  const vault = createVaultReadModel({ vaultRoot: ledger.root, entities: [watch, sample] });
  const baseline = createVaultReadModel({ vaultRoot: ledger.root, entities: [sample] });
  assert.deepEqual(collectWearableDataset(vault, {}), collectWearableDataset(baseline, {}));
  assert.deepEqual(buildMetricProjection(vault), buildMetricProjection(baseline));
  assert.deepEqual(buildMetricProjection(vault).metricPoints.map(point => point.value), [combined.value]);

  const differentDays = [sample, { ...watch, attributes: { ...watch.attributes, dayKey: "2026-05-10" } }];
  assert.equal(excludeShadowedAppleHealthStreams(differentDays), differentDays);
});
