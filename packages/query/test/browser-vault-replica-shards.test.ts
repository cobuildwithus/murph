import assert from "node:assert/strict";
import { sampleLabs } from "./medical-summary-fixture.ts";

import type { ExperimentOutcome } from "@murphai/contracts";
import { test } from "vitest";

import {
  assembleBrowserVaultCoreReplica,
  assembleBrowserVaultReplicaShards,
  BROWSER_VAULT_CORE_SHARD_SCHEMA,
  BROWSER_VAULT_LABS_SHARD_SCHEMA,
  BROWSER_VAULT_METRIC_BUCKET_IDS,
  BROWSER_VAULT_METRIC_BUCKET_SHARD_SCHEMA,
  BROWSER_VAULT_METRICS_SHARD_SCHEMA,
  BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
  BROWSER_VAULT_REPLICA_POLICY_ID,
  BROWSER_VAULT_REPLICA_SCHEMA,
  BROWSER_VAULT_REPLICA_SHARD_SET_SCHEMA,
  createBrowserVaultCoreQueryClient,
  createBrowserVaultInteractiveMetricsQueryClient,
  createBrowserVaultInteractiveQueryClient,
  createBrowserVaultQueryClient,
  getBrowserVaultMetricBucketId,
  parseBrowserVaultCoreShard,
  parseBrowserVaultLabsShard,
  parseBrowserVaultMetricsShard,
  parseBrowserVaultMetricBucketShard,
  parseBrowserVaultReplica,
  parseBrowserVaultReplicaPayload,
  parseBrowserVaultReplicaShards,
  splitBrowserVaultReplica,
  type BrowserVaultReplica,
} from "../src/browser.ts";

test("core shards keep an empty run-card array for Web skew and drop older producers' cards", async () => {
  const shards = await splitBrowserVaultReplica(createReplica());
  // Web builds from before run-card removal still require this core array.
  assert.deepEqual(shards.core.experimentRunCards, []);

  const olderProducerCore = JSON.parse(JSON.stringify({
    ...shards.core,
    experimentRunCards: [{ schema: "murph.browser-vault.experiment-run-card.v1" }],
  })) as unknown;
  assert.deepEqual(parseBrowserVaultCoreShard(olderProducerCore).experimentRunCards, []);
  assert.equal(
    "experimentRunCards" in assembleBrowserVaultCoreReplica(
      parseBrowserVaultCoreShard(olderProducerCore),
    ),
    false,
  );
});

test("legacy Patterns payloads are ignored without losing Journal data", async () => {
  const replica = createReplica();
  const legacy = { ...replica, personalPatterns: { malformed: "retired feature" } };
  const parsed = parseBrowserVaultReplica(legacy);
  assert.equal("personalPatterns" in parsed, false);
  assert.deepEqual(parsed.journal, replica.journal);
  const shards = await splitBrowserVaultReplica(replica);
  const parsedCore = parseBrowserVaultCoreShard({
    ...shards.core,
    personalPatterns: { malformed: "retired feature" },
  });
  assert.equal("personalPatterns" in parsedCore, false);
  assert.deepEqual(parsedCore.journal, replica.journal);
});

test("an unreadable summary leaves the other lab rows available in both replica formats", async () => {
  const replica = createReplica();
  replica.labResultRows = sampleLabs();
  const { labs } = await splitBrowserVaultReplica(replica);
  const medicalSummary = { sections: [{ heading: "Future section" }] };
  for (const parsed of [parseBrowserVaultReplica({ ...replica, medicalSummary }), parseBrowserVaultLabsShard({ ...labs, medicalSummary })]) {
    assert.equal("medicalSummary" in parsed, false);
    assert.deepEqual(parsed.labResultRows, replica.labResultRows);
  }
});

test("browser vault replicas split into independently parseable core, metrics index, buckets, and labs shards", async () => {
  const replica = createReplica();
  const outcome = createCurrentOutcome(0);
  replica.experimentOutcomes = [outcome];
  replica.entities.push({
    attributes: {},
    bodyPreview: "A private note preview.",
    date: "2026-08-12",
    experimentSlug: null,
    family: "journal",
    id: "journal-1",
    kind: "journal_entry",
    links: [],
    lookupIds: ["journal-1"],
    occurredAt: "2026-08-12T09:00:00.000Z",
    recordClass: "bank",
    status: null,
    stream: null,
    tags: ["recovery"],
    title: "Daily note",
  });
  replica.searchRows.push({
    date: "2026-08-12",
    entityId: "journal-1",
    family: "journal",
    id: "journal-1",
    kind: "journal_entry",
    occurredAt: "2026-08-12T09:00:00.000Z",
    tags: ["recovery"],
    text: "Daily note\nA private note preview.\njournal_entry\nrecovery",
    title: "Daily note",
  });
  replica.metricRows.push({
    biomarkerKey: null,
    comparator: null,
    confidence: "high",
    context: {},
    date: "2026-08-12",
    grain: "day",
    id: "metric-row-1",
    metricKey: "steps",
    observedAt: "2026-08-12T09:00:00.000Z",
    pointIds: ["point-1"],
    recordIds: ["record-1"],
    rowSchema: "murph.browser-vault.metric-row.v1",
    sourceFamily: "sample",
    sourceKind: "activity-summary",
    sourceLabel: "Device",
    statistic: "value",
    unit: "count",
    value: 1,
    valueLabel: null,
  });
  const shards = await splitBrowserVaultReplica(replica);

  assert.equal(shards.schema, BROWSER_VAULT_REPLICA_SHARD_SET_SCHEMA);
  assert.equal(shards.core.schema, BROWSER_VAULT_CORE_SHARD_SCHEMA);
  assert.equal(shards.metrics.schema, BROWSER_VAULT_METRICS_SHARD_SCHEMA);
  assert.equal(shards.labs.schema, BROWSER_VAULT_LABS_SHARD_SCHEMA);
  assert.deepEqual(
    Object.keys(shards.metricBuckets).slice().sort(),
    BROWSER_VAULT_METRIC_BUCKET_IDS.slice().sort(),
  );
  assert.equal("metricRows" in shards.core, false);
  assert.equal("labResultRows" in shards.core, false);
  assert.equal("searchRows" in shards.core, false);
  assert.equal("experimentOutcomes" in shards.core, false);
  assert.deepEqual(shards.core.journal, replica.journal);
  assert.equal("entities" in shards.metrics, false);
  assert.equal("metricRows" in shards.metrics, false);
  assert.deepEqual(shards.metrics.experimentOutcomes, [outcome]);
  assert.equal(shards.metrics.metricRowCount, 1);
  assert.deepEqual(shards.metrics.metricDirectory, [
    {
      bucketId: await getBrowserVaultMetricBucketId("steps"),
      metricKey: "steps",
      rowCount: 1,
    },
  ]);
  const stepsBucketId = await getBrowserVaultMetricBucketId("steps");
  const physicalRow =
    shards.metricBuckets[stepsBucketId].series[0]?.rows[0] ?? {};
  assert.equal("rowSchema" in physicalRow, false);
  assert.equal("metricKey" in physicalRow, false);
  assert.equal(
    shards.metricBuckets[stepsBucketId].schema,
    BROWSER_VAULT_METRIC_BUCKET_SHARD_SCHEMA,
  );

  const outcomeHeavyShards = await splitBrowserVaultReplica({
    ...replica,
    experimentOutcomes: Array.from({ length: 10 }, (_, index) =>
      createCurrentOutcome(index),
    ),
  });
  assert.equal(
    JSON.stringify(outcomeHeavyShards.core),
    JSON.stringify(shards.core),
  );
  assert.ok(
    JSON.stringify(outcomeHeavyShards.metrics).length >
      JSON.stringify(shards.metrics).length,
  );

  const serialized = JSON.parse(JSON.stringify(shards));
  const parsedShards = await parseBrowserVaultReplicaShards(serialized);

  assert.deepEqual(parseBrowserVaultCoreShard(shards.core), parsedShards.core);
  assert.deepEqual(
    parseBrowserVaultMetricsShard(shards.metrics),
    parsedShards.metrics,
  );
  assert.deepEqual(parseBrowserVaultLabsShard(shards.labs), parsedShards.labs);
  assert.deepEqual(
    await parseBrowserVaultMetricBucketShard(
      shards.metricBuckets[stepsBucketId],
      stepsBucketId,
    ),
    parsedShards.metricBuckets[stepsBucketId],
  );
  assert.deepEqual(
    assembleBrowserVaultReplicaShards(parsedShards),
    parseBrowserVaultReplica(replica),
  );
  assert.deepEqual(
    await parseBrowserVaultReplicaPayload(serialized),
    parseBrowserVaultReplica(replica),
  );
});

test("browser vault replica payload parsing preserves legacy monolith compatibility", async () => {
  const { generation: _generation, ...legacyReplica } = createReplica();
  const parsedLegacy = await parseBrowserVaultReplicaPayload(legacyReplica);

  assert.equal(parsedLegacy.generation, undefined);
  assert.deepEqual(parsedLegacy, parseBrowserVaultReplica(legacyReplica));
  assert.deepEqual(
    assembleBrowserVaultReplicaShards(
      await splitBrowserVaultReplica(parsedLegacy),
    ),
    parsedLegacy,
  );
});

test("browser vault shard assembly rejects mixed replica versions", async () => {
  const shards = await splitBrowserVaultReplica(createReplica());
  shards.metrics.identity = {
    ...shards.metrics.identity,
    dataVersion: "different-version",
  };

  assert.throws(
    () => assembleBrowserVaultReplicaShards(shards),
    /metrics index shard identity must match the core shard identity/u,
  );
});

test("browser vault assembly requires hash-verified buckets and exact partial index coverage", async () => {
  const replica = createReplica();
  replica.metricRows.push({
    biomarkerKey: null,
    comparator: null,
    confidence: "high",
    context: {},
    date: "2026-08-12",
    grain: "day",
    id: "row",
    metricKey: "steps",
    observedAt: "2026-08-12T00:00:00.000Z",
    pointIds: [],
    recordIds: [],
    rowSchema: "murph.browser-vault.metric-row.v1",
    sourceFamily: null,
    sourceKind: null,
    sourceLabel: null,
    statistic: "value",
    unit: "count",
    value: 1,
    valueLabel: null,
  });
  const shards = await splitBrowserVaultReplica(replica);
  const stepsBucketId = await getBrowserVaultMetricBucketId("steps");
  const unverifiedBucket = { ...shards.metricBuckets[stepsBucketId] };

  assert.throws(
    () =>
      createBrowserVaultInteractiveMetricsQueryClient(
        shards.core, shards.metrics, { [stepsBucketId]: unverifiedBucket },
      ),
    /must come from the bucket parser or replica splitter/u,
  );
  assert.throws(
    () =>
      createBrowserVaultInteractiveMetricsQueryClient(
        shards.core,
        { ...shards.metrics, metricDirectory: [] },
        { [stepsBucketId]: shards.metricBuckets[stepsBucketId] },
      ),
    /does not match the metrics index directory/u,
  );
});

test("browser vault loaded clients distinguish unloaded, loaded-empty, and loaded metric series", async () => {
  const replica = createReplica();
  replica.metricRows.push({
    biomarkerKey: null,
    comparator: null,
    confidence: "high",
    context: { preserved: true },
    date: "2026-08-12",
    grain: "day",
    id: "metric-row-1",
    metricKey: "steps",
    observedAt: "2026-08-12T09:00:00.000Z",
    pointIds: ["point-1"],
    recordIds: ["record-1"],
    rowSchema: "murph.browser-vault.metric-row.v1",
    sourceFamily: "sample",
    sourceKind: "activity-summary",
    sourceLabel: "Device",
    statistic: "value",
    unit: "count",
    value: 1,
    valueLabel: null,
  });
  const shards = await splitBrowserVaultReplica(replica);
  const stepsBucketId = await getBrowserVaultMetricBucketId("steps");
  const coreOnly = createBrowserVaultCoreQueryClient(shards.core);
  assert.equal(coreOnly.capability, "core");
  assert.equal("metricRows" in coreOnly.replica, false);

  const withMetrics = createBrowserVaultInteractiveMetricsQueryClient(
    shards.core, shards.metrics,
  );
  assert.equal(
    withMetrics.metricCoverage.get("steps").status,
    "unloaded",
  );
  assert.equal(
    withMetrics.metricCoverage.get("unknown-metric").status,
    "loaded-empty",
  );
  assert.throws(
    () =>
      withMetrics.metrics.series({ metricKey: "steps" }),
    /is not loaded for steps/u,
  );
  const withSteps = createBrowserVaultInteractiveQueryClient(
    shards.core, shards.metrics, shards.labs,
    { [stepsBucketId]: shards.metricBuckets[stepsBucketId] },
  );
  assert.equal(withSteps.capability, "core+metrics-partial+labs");
  assert.equal(
    withSteps.metricCoverage.get("steps").status,
    "loaded",
  );
  assert.deepEqual(
    withSteps.metrics.series({ metricKey: "steps" }),
    replica.metricRows,
  );
  assert.equal(
    "metricRows" in withSteps.replica,
    false,
  );

  const all = createBrowserVaultQueryClient(assembleBrowserVaultReplicaShards(shards));
  assert.equal(all.capability, "core+metrics+labs");
});

test("browser vault shard parsers validate schemas, bucket placement, and generation metadata", async () => {
  const replica = createReplica();
  replica.metricRows.push({
    biomarkerKey: null,
    comparator: null,
    confidence: "high",
    context: {},
    date: "2026-08-12",
    grain: "day",
    id: "row",
    metricKey: "steps",
    observedAt: "2026-08-12T00:00:00.000Z",
    pointIds: [],
    recordIds: [],
    rowSchema: "murph.browser-vault.metric-row.v1",
    sourceFamily: null,
    sourceKind: null,
    sourceLabel: null,
    statistic: "value",
    unit: "count",
    value: 1,
    valueLabel: null,
  });
  const shards = await splitBrowserVaultReplica(replica);

  assert.throws(
    () => parseBrowserVaultCoreShard({ ...shards.core, schema: "wrong" }),
    /core shard\.schema must be murph\.browser-vault-replica\.core\.v1/u,
  );
  assert.throws(
    () =>
      parseBrowserVaultMetricsShard({
        ...shards.metrics,
        identity: { ...shards.metrics.identity, generation: 0 },
      }),
    /metrics shard\.identity\.generation must be a positive safe integer/u,
  );
  const stepsBucketId = await getBrowserVaultMetricBucketId("steps");
  const wrongBucketId = BROWSER_VAULT_METRIC_BUCKET_IDS.find(
    (id) => id !== stepsBucketId,
  )!;
  await assert.rejects(
    () =>
      parseBrowserVaultMetricBucketShard(
        { ...shards.metricBuckets[stepsBucketId], bucketId: wrongBucketId },
        wrongBucketId,
      ),
    /contains a metric key assigned to bucket/u,
  );
});

test("browser vault metric bucket assignment has stable SHA-256 test vectors", async () => {
  // Changing any vector requires a generation bump so old refs are never read
  // with a new canonical-key placement rule.
  assert.ok(BROWSER_VAULT_REPLICA_CURRENT_GENERATION >= 15);
  assert.equal(await getBrowserVaultMetricBucketId("spo2"), "02");
  assert.equal(await getBrowserVaultMetricBucketId("lowest-spo2"), "19");
  assert.equal(await getBrowserVaultMetricBucketId("estimated-vo2-max"), "0d");
  assert.equal(await getBrowserVaultMetricBucketId("resting-heart-rate"), "14");
});

function createReplica(): BrowserVaultReplica {
  return {
    assistantSummary: {
      highlights: ["A compact core summary."],
      latestDate: "2026-08-12",
    },
    entities: [],
    experimentOutcomes: [],
    generatedAt: "2026-08-13T12:00:00.000Z",
    generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
    hasLabBiomarkers: false,
    journal: {
      days: [
        {
          date: "2026-08-12",
          events: [
            {
              date: "2026-08-12",
              details: [],
              occurredAt: "2026-08-12T09:00:00.000Z",
              id: "journal-event-1",
              kind: "note",
              metrics: {
                activityMinutes: 0,
                deepSleepMinutes: null,
                hrvMs: null,
                readinessScore: null,
                recoveryScore: null,
                remSleepMinutes: null,
                respiratoryRate: null,
                restingHeartRateBpm: null,
                sleepEfficiencyPercent: null,
                sleepMinutes: null,
                sleepScore: null,
                spo2Percent: null,
              },
              records: [
                {
                  id: "journal-record-1",
                  kind: "note",
                  label: "Felt rested",
                  occurredAt: "2026-08-12T09:00:00.000Z",
                  source: "manual",
                  summary: null,
                  tags: ["journal"],
                  timeZone: "Europe/Warsaw",
                },
              ],
              summary: null,
              timing: "timed",
              timeZone: "Europe/Warsaw",
              title: "Felt rested",
            },
          ],
        },
      ],
      eventCount: 1,
      recordCount: 1,
      weeks: [],
      windowDays: 120,
    },
    labResultRows: [],
    metricGoalProgressRows: [],
    metricRows: [],
    metricSelectionRows: [],
    policy: {
      bodyPreviewChars: 280,
      excludedFamilies: ["audit"],
      id: BROWSER_VAULT_REPLICA_POLICY_ID,
      includedFamilies: ["journal"],
      metricLookbackDays: 365,
    },
    schema: BROWSER_VAULT_REPLICA_SCHEMA,
    searchRows: [],
    source: {
      dataVersion: "data-version",
      sourceBundleHash: "source-bundle-hash",
    },
    sourceHealthRows: [],
    timelineRows: [],
    weeklySampleSummaries: [],
  };
}

function createCurrentOutcome(sequence: number): ExperimentOutcome {
  const suffix = String(sequence);
  return {
    adherenceSummary: {
      completedSessions: 1,
      minimumUsefulSessions: 1,
      status: "met_target",
      targetSessions: 1,
    },
    asOf: "2026-08-12",
    commonsProtocolRef: null,
    conclusion: {
      caveats: [],
      headline: "Saved result",
      plainLanguage: "The saved analysis retained its daily points.",
    },
    confidence: { level: "medium", reasons: ["Two days of evidence."] },
    confounders: [],
    effectiveProtocolSnapshot: null,
    experiment: {
      id: `exp_01ARZ3NDEKTSV4RRFFQ69G5FA${suffix}`,
      slug: `saved-outcome-${suffix}`,
      status: "completed",
      title: `Saved outcome ${suffix}`,
    },
    generatedAt: "2026-08-13T12:00:00.000Z",
    metricResults: [
      {
        baseline: { daysWithData: 1, mean: 62, totalDays: 1, unit: "bpm" },
        baselineDayCount: 1,
        baselineMean: 62,
        biomarkerKey: "biomarker:resting-heart-rate",
        completeness: "good",
        deltaAbs: -4,
        deltaPct: -6.45,
        expectedDirection: "decrease",
        intervention: { daysWithData: 1, mean: 58, totalDays: 1, unit: "bpm" },
        interventionDayCount: 1,
        interventionMean: 58,
        label: "Resting heart rate",
        movedAsExpected: true,
        points: [
          { date: "2026-08-11", phase: "baseline", unit: "bpm", value: 62 },
          { date: "2026-08-12", phase: "intervention", unit: "bpm", value: 58 },
        ],
        unit: "bpm",
      },
    ],
    outcomeId: `outcome-${suffix}`,
    protocolRef: null,
    schemaVersion: "murph.experiment-outcome.v2",
    windows: {
      baselineEnd: "2026-08-11",
      baselineStart: "2026-08-11",
      interventionEnd: "2026-08-12",
      interventionStart: "2026-08-12",
    },
  };
}


test("demographics survives split, parse and assemble without collapsing legacy absence to known-null", async () => {
  const legacy = createReplica();
  legacy.generation = 17;
  delete legacy.demographics;
  const old = assembleBrowserVaultCoreReplica(parseBrowserVaultCoreShard((await splitBrowserVaultReplica(legacy)).core));
  assert.equal("demographics" in old, false);
  for (const status of ["resolved", "unresolved"] as const) {
    const current = { ...legacy, generation: 18, demographics: {
      birthYear: null, birthYearPrecision: null, biologicalSex: null, status, revision: "a".repeat(64),
    } };
    const shards = await splitBrowserVaultReplica(current);
    const parsed = await parseBrowserVaultReplicaShards(JSON.parse(JSON.stringify(shards)));
    assert.deepEqual(assembleBrowserVaultReplicaShards(parsed).demographics, current.demographics);
    assert.deepEqual(assembleBrowserVaultCoreReplica(parsed.core).demographics, current.demographics);
    assert.deepEqual(parseBrowserVaultReplica(current).demographics, current.demographics);
  }
  const withBirthYearSource = {
    ...legacy,
    generation: 18,
    demographics: {
      birthYear: 1986,
      birthYearPrecision: "exact" as const,
      birthYearSource: "dob" as const,
      biologicalSex: "female" as const,
      status: "resolved" as const,
      revision: "b".repeat(64),
    },
  };
  const parsedWithSource = await parseBrowserVaultReplicaShards(
    JSON.parse(JSON.stringify(await splitBrowserVaultReplica(withBirthYearSource))),
  );
  assert.deepEqual(
    assembleBrowserVaultCoreReplica(parsedWithSource.core).demographics,
    withBirthYearSource.demographics,
  );
});


test("displayName survives the core and monolith parsers while legacy absence stays absent", async () => {
  const legacy = createReplica();
  assert.equal("displayName" in parseBrowserVaultReplica(legacy), false);
  const old = assembleBrowserVaultCoreReplica(parseBrowserVaultCoreShard((await splitBrowserVaultReplica(legacy)).core));
  assert.equal("displayName" in old, false);
  const current = { ...legacy, displayName: "Avery" };
  const shards = await splitBrowserVaultReplica(current);
  const parsed = await parseBrowserVaultReplicaShards(JSON.parse(JSON.stringify(shards)));
  assert.equal(assembleBrowserVaultReplicaShards(parsed).displayName, "Avery");
  assert.equal(assembleBrowserVaultCoreReplica(parsed.core).displayName, "Avery");
  assert.equal(parseBrowserVaultReplica(current).displayName, "Avery");
  assert.equal("displayName" in parsed.labs, false);
  assert.equal("displayName" in parsed.metrics, false);
});

test("memberActionsThrough survives split, parse and assemble and core searchRows stays lazy until accessed", async () => {
  const legacy = createReplica();
  assert.equal("memberActionsThrough" in parseBrowserVaultReplica(legacy), false);
  const current = { ...legacy, memberActionsThrough: "42" };
  const shards = await splitBrowserVaultReplica(current);
  const parsed = await parseBrowserVaultReplicaShards(JSON.parse(JSON.stringify(shards)));
  const coreAssembled = assembleBrowserVaultCoreReplica(parsed.core);
  assert.equal(coreAssembled.memberActionsThrough, "42");
  assert.equal(assembleBrowserVaultReplicaShards(parsed).memberActionsThrough, "42");
  assert.equal(parseBrowserVaultReplica(current).memberActionsThrough, "42");
  // searchRows is exposed as a lazy enumerable getter so core reads avoid wasted allocations.
  const descriptor = Object.getOwnPropertyDescriptor(coreAssembled, "searchRows");
  assert.equal(typeof descriptor?.get, "function");
  assert.equal(descriptor?.enumerable, true);
  assert.deepEqual(coreAssembled.searchRows, current.searchRows);
});
