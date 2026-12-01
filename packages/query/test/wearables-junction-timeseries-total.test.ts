import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { onTestFinished, test } from "vitest";

import { toBrowserVaultMetricRows } from "../src/browser-replica/metric-points.ts";
import {
  listMetricPoints,
  readVaultRawTolerant,
  rebuildQueryProjection,
  selectMetricSeries,
  summarizeWearableActivityRuntime,
} from "../src/index.ts";
import { suppressPartialJunctionActivityTotals } from "../src/wearables/candidates.ts";
import type { WearableMetricCandidate } from "../src/wearables/types.ts";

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
  suppressPartialJunctionActivityTotals(candidates).candidates.map((entry) => entry.value);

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
  const { suppressionEvidence } = suppressPartialJunctionActivityTotals([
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

test.each([
  ["steps", "steps", "steps"],
  ["distance", "distanceKm", "distance-km"],
  ["floors-climbed", "floorsClimbed", "floors-climbed"],
])("a tied merged %s wins within its source, day and metric", (resource, metric, metricKey) => {
  const source = "apple-health-kit";
  const stream = (sourceType: string, value: number) => candidate(source, resource, value, {
    metric, dataOrigin: { version: 1, aggregatorProvider: "junction", sourceProviderSlug: source, sourceType },
    recordIds: [`evt_stream_${sourceType || "untyped"}`],
  });
  const devices = ["phone", "watch", "unknown", ""].map((type, i) => stream(type, 18 + i));
  const merged = stream("multiple-sources", 21);
  const otherDay = { ...devices[0], date: "2026-05-05" };
  const otherSource = candidate("garmin", resource, 17, { metric });
  const result = suppressPartialJunctionActivityTotals([otherDay, ...devices, otherSource, merged]);
  assert.deepEqual(result.candidates, [otherDay, otherSource, merged]);
  assert.deepEqual(result.suppressionEvidence, devices.map(device => ({ date, metricKey, recordIds: device.recordIds })));
  assert.deepEqual(suppressPartialJunctionActivityTotals([merged, ...devices]).candidates, [merged]);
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

async function projectRecords(records: readonly object[]) {
  const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-query-junction-timeseries-total-"));
  onTestFinished(() => rm(vaultRoot, { recursive: true, force: true }));
  const eventLedgerPath = path.join(vaultRoot, "ledger/events/2026/2026-05.jsonl");
  await mkdir(path.dirname(eventLedgerPath), { recursive: true });
  await writeFile(eventLedgerPath, records.map(entry => JSON.stringify(entry)).join("\n").concat("\n"));
  await rebuildQueryProjection(vaultRoot);
  return vaultRoot;
}

test.each([
  { field: "steps", resource: "steps", metric: "steps", unit: "count" },
  { field: "distanceKm", resource: "distance", metric: "distance-km", unit: "km" },
  { field: "floorsClimbed", resource: "floors-climbed", metric: "floors-climbed", unit: "count" },
] as const)("the stored day and browser series agree on one $metric total", async ({ field, resource, metric, unit }) => {
  const fallbackDate = "2026-05-04";
  const mergedDate = "2026-05-05";
  const rawMetric = metric === "steps" ? "daily-steps" : metric;
  const record = (id: string, stream: string, sourceType: string, value: number, day = date, hour = "22") => ({
    schemaVersion: "murph.event.v1",
    id,
    kind: "observation",
    occurredAt: `${day}T${hour}:00:00Z`,
    recordedAt: `${day}T${hour}:05:00Z`,
    dayKey: day,
    source: "device",
    title: "Activity reading",
    metric: rawMetric,
    observationGrain: "summary",
    value,
    unit,
    externalRef: {
      system: "junction",
      resourceType: `junction-apple-health-kit-${stream}`,
      resourceId: `${stream}-${id}`,
      facet: rawMetric,
    },
    dataOrigin: {
      version: 1,
      aggregatorProvider: "junction",
      sourceProviderSlug: "apple-health-kit",
      sourceType,
    },
  });

  const records = [
    record("evt_timeseries_total_summary", "activity", "multiple_sources", 24),
    record("evt_timeseries_total_watch", resource, "watch", 14),
    record("evt_timeseries_total_phone", resource, "phone", 9),
    record("evt_timeseries_total_fallback", resource, "watch", 12, fallbackDate),
    record("evt_split_merged", resource, "multiple_sources", 18, mergedDate, "07"),
    record("evt_split_watch", resource, "watch", 22, mergedDate, "19"),
    record("evt_split_phone", resource, "phone", 7, mergedDate),
  ];
  const expected = [[date, 24], [fallbackDate, 12], [mergedDate, 22]];
  if (metric === "steps") {
    for (const [day, invalid] of [["2026-05-06", 0], ["2026-05-07", 1_074_218]] as const) {
      records.push(record(`evt_invalid_merged_${invalid}`, resource, "multiple_sources", invalid, day));
      records.push(record(`evt_valid_watch_${invalid}`, resource, "watch", 4_267, day));
      expected.push([day, 4_267]);
    }
  }
  const vaultRoot = await projectRecords(records);

  const [summary] = await summarizeWearableActivityRuntime(vaultRoot, { date });

  assert.equal(summary?.[field].selection.value, 24);
  assert.equal(summary?.[field].confidence.candidateCount, 1);

  // Goals and experiments aggregate metric points, so the partial totals
  // must not surface there as extra points for the day.
  const points = await listMetricPoints(vaultRoot, { metricKey: metric });
  assert.deepEqual(points.map(point => [point.effectiveDate, point.value]).sort(), expected);
  assert.deepEqual(toBrowserVaultMetricRows({ points }).map(row => [row.date, row.value]), expected);
  const [mergedDay] = await summarizeWearableActivityRuntime(vaultRoot, { date: mergedDate });
  assert.equal(mergedDay?.[field].selection.value, 22);
  assert.equal(mergedDay?.[field].confidence.candidateCount, 1);
});

function energyReadings(metric: "active-calories" | "basal-calories") {
  const resource = metric === "active-calories" ? "calories-active" : "calories-basal";
  const grain = metric === "active-calories" ? "derived_fact" : "summary";
  return (source: string, type: string, value: number, day = date, time = "08:12", stream = resource) => {
    const id = `evt_energy_${value}`;
    return {
      schemaVersion: "murph.event.v1", id, kind: "observation", occurredAt: `${day}T${time}:00Z`, recordedAt: `${day}T23:46:00Z`,
      dayKey: day, source: "device", title: "Energy reading", metric, observationGrain: grain, value, unit: "kcal",
      externalRef: { system: "junction", resourceType: `junction-${source}-${stream}`, resourceId: id, facet: metric },
      dataOrigin: { version: 1, aggregatorProvider: "junction", sourceProviderSlug: source, sourceType: type },
    };
  };
}

test.each(["active-calories", "basal-calories"] as const)("%s retains later increases and uncovered buckets", async metric => {
  const reading = energyReadings(metric);
  const nextDay = "2026-05-04";
  const otherEnergy = metric === "active-calories" ? "calories-basal" : "calories-active";
  const alias = metric === "active-calories" ? "calories_active" : "calories_basal";
  const readings = [
    { ...reading("apple-health-kit", "phone", 23, date, "08:48"), metric: alias },
    reading("apple-health-kit", "multiple_sources", 54),
    reading("apple-health-kit", "watch", 83, date, "08:05"),
    reading("apple-health-kit", "watch", 32, date, "17:28"),
    reading("health-connect", "watch", 41, date, "08:54"),
    reading("health-connect", "multiple_sources", 26),
    reading("apple-health-kit", "watch", 19, nextDay),
    reading("apple-health-kit", "phone", 12, nextDay),
    { ...reading("apple-health-kit", "multiple_sources", 31, nextDay, "08:36", otherEnergy), metric: otherEnergy },
  ];
  if (metric === "active-calories") readings.push(
    reading("apple-health-kit", "multiple-sources", 35, date, "13:13"),
    { ...reading("apple-health-kit", "multiple_sources", 68, nextDay, "15:16", "activity"), observationGrain: "summary" },
  );
  const root = await projectRecords(readings);
  const vault = await readVaultRawTolerant(root);
  assert.deepEqual(vault.events.map(event => event.entityId).sort(), readings.map(record => record.id).sort());

  const points = await listMetricPoints(root, { metricKey: metric });
  const rows = toBrowserVaultMetricRows({ points });
  const kept = metric === "active-calories" ? [12, 19, 32, 35, 41, 54, 68] : [12, 19, 41, 54];
  assert.deepEqual(points.map(point => point.value).sort(), kept.sort());
  assert.deepEqual(rows.map(row => row.value).sort(), kept.sort());
  const sums = selectMetricSeries({ aggregation: "sum", metricKey: metric, points });
  assert.equal(sums.rows.find(row => row.date === date)?.value, metric === "active-calories" ? 162 : 95);
});

test("both merged-only readings in one energy hour stay available", async () => {
  const reading = energyReadings("active-calories");
  const root = await projectRecords([
    reading("health-connect", "multiple_sources", 36, date, "09:13"),
    reading("health-connect", "multiple-sources", 62, date, "09:35"),
  ]);
  const points = await listMetricPoints(root, { metricKey: "active-calories" });
  assert.deepEqual(points.map(point => point.value).sort(), [36, 62]);
});

test("malformed energy timestamps on different dates both survive projection", async () => {
  const reading = energyReadings("active-calories");
  const nextDay = "2026-05-04";
  const root = await projectRecords([
    reading("health-connect", "multiple_sources", 28, date, "bad-time"),
    reading("health-connect", "watch", 46, nextDay, "missing-hour"),
  ]);
  const points = await listMetricPoints(root, { metricKey: "active-calories" });
  assert.deepEqual(points.map(point => [point.effectiveDate, point.value]).sort(), [[date, 28], [nextDay, 46]]);
  assert.ok(points.every(point => Number.isNaN(Date.parse(point.observedAt))));
});
