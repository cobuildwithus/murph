import { createHash } from "node:crypto";
import assert from "node:assert/strict";

import {
  experimentOutcomeSchema,
  type ExperimentOutcome,
} from "@murphai/contracts";
import { test } from "vitest";

import type { MetricPoint } from "../src/metrics/index.ts";
import {
  BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
  BROWSER_VAULT_REPLICA_SCHEMA,
  createBrowserVaultQueryClient,
  createBrowserVaultReplica,
  createVaultReadModel,
  hashBrowserVaultReplicaData,
  parseBrowserVaultReplica,
} from "../src/browser.ts";
import { analyzeExperimentOutcome, buildMetricProjection } from "../src/index.ts";
import { stringifyJsonCooperatively, writeJsonCooperatively } from "../src/browser-replica/json.ts";

type BrowserVaultEntity = Parameters<typeof createVaultReadModel>[0]["entities"][number];
type CreateReplicaInput = Omit<Parameters<typeof createBrowserVaultReplica>[0], "metricPoints">;

async function createBrowserVaultReplicaFromVault(input: CreateReplicaInput) {
  return createBrowserVaultReplica({
    ...input,
    metricPoints: buildMetricProjection(input.vault).metricPoints,
  });
}

test("browser vault replicas round-trip and expose the query-client selectors", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "a".repeat(64),
    vault: createVaultReadModel({
      entities: [
        createEntity("experiment", "exp_1", {
          body: "# Trial\n\nShort walks are helping with afternoon energy.\n",
          date: "2026-04-18",
          experimentSlug: "light-morning-walk",
          occurredAt: "2026-04-18T08:00:00.000Z",
          status: "active",
          tags: ["movement"],
          title: "Morning walk",
        }),
        createEntity("journal", "journal_1", {
          body: "# Note\n\nFelt steadier after a full night of sleep.\n",
          date: "2026-04-20",
          occurredAt: "2026-04-20T07:30:00.000Z",
          tags: ["sleep", "travel"],
          title: "Travel recovery note",
        }),
        createEntity("sample", "sample_1", {
          attributes: {
            unit: "min",
            value: 430,
          },
          date: "2026-04-20",
          occurredAt: "2026-04-20T08:30:00.000Z",
          stream: "sleep_duration_minutes",
          title: "Sleep duration",
        }),
        createEntity("sample", "sample_2", {
          attributes: {
            unit: "min",
            value: 400,
          },
          date: "2026-04-13",
          occurredAt: "2026-04-13T08:30:00.000Z",
          stream: "sleep_duration_minutes",
          title: "Sleep duration",
        }),
      ],
      metadata: {
        title: "Browser vault fixture",
      },
      vaultRoot: "browser://vault",
    }),
  });

  assert.equal(replica.schema, BROWSER_VAULT_REPLICA_SCHEMA);
  assert.equal(replica.generation, BROWSER_VAULT_REPLICA_CURRENT_GENERATION);
  assert.equal(replica.source.sourceBundleHash, "a".repeat(64));
  assert.match(replica.source.dataVersion, /^[0-9a-f]{64}$/u);

  const client = createBrowserVaultQueryClient(parseBrowserVaultReplica(replica));

  assert.ok(client.timeline.list().some((entry) => entry.title === "Travel recovery note"));
  assert.equal(client.entities.get("exp_1")?.title, "Morning walk");
  assert.ok(client.search("steadier").some((row) => row.entityId === "journal_1"));
});

test("browser vault Journal keeps the next local day in positive time zones", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-08-31T17:30:00.000Z",
    sourceBundleHash: "local-day-journal".padEnd(64, "a"),
    vault: createVaultReadModel({
      entities: [
        createEntity("event", "singapore_evening_note", {
          attributes: {
            note: "Evening walk",
            noteType: "journal-factor",
            source: "manual",
            timeZone: "Asia/Singapore",
          },
          date: "2026-09-01",
          kind: "note",
          occurredAt: "2026-09-01T00:30:00.000Z",
          title: "Evening walk",
        }),
      ],
      metadata: null,
      vaultRoot: "browser://positive-time-zone-journal",
    }),
  });

  assert.equal(replica.journal?.days[0]?.date, "2026-09-01");
  assert.equal(replica.journal?.days[0]?.events[0]?.title, "Evening walk");
});

test("browser vault replicas omit Habitat context after Environment retirement", async () => {
  const indicators = {
    darkness: "blackout",
    night_temp_c: 19,
  };
  const indicatorRecordedAt = {
    darkness: "2026-04-20T06:00:00.000Z",
    night_temp_c: "2026-04-20T06:00:00.000Z",
  };
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "h".repeat(64),
    vault: createVaultReadModel({
      entities: [
        createEntity("habitat", "hab_sleep", {
          attributes: {
            aspect: "sleep-environment",
            domain: "environment",
            indicators,
            indicatorRecordedAt,
            note: "Bedroom runs cool and dark.",
          },
          frontmatter: {
            aspect: "sleep-environment",
            domain: "environment",
            indicators,
            indicatorRecordedAt,
            note: "Bedroom runs cool and dark.",
          },
          kind: "habitat",
          path: "bank/habitat/sleep-environment.md",
          status: "active",
          title: "Bedroom & sleep",
        }),
      ],
      metadata: {
        title: "Browser vault fixture",
      },
      vaultRoot: "browser://vault",
    }),
  });

  const client = createBrowserVaultQueryClient(parseBrowserVaultReplica(replica));
  assert.equal(client.entities.get("hab_sleep"), null);
  assert.equal(JSON.stringify(replica).includes("Bedroom runs cool and dark."), false);
});

test("browser vault replica dataVersion stays stable when only generatedAt changes", async () => {
  const vault = createVaultReadModel({
    entities: [
      createEntity("journal", "journal_1", {
        body: "Kept the baseline ordinary.",
        title: "Baseline note",
      }),
    ],
    metadata: null,
    vaultRoot: "browser://vault",
  });

  const first = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "b".repeat(64),
    vault,
  });
  const second = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-21T12:00:00.000Z",
    sourceBundleHash: "b".repeat(64),
    vault,
  });

  assert.equal(first.source.dataVersion, second.source.dataVersion);
});

test("browser vault replica dataVersion changes when only sourceBundleHash changes", async () => {
  const vault = createVaultReadModel({
    entities: [
      createEntity("journal", "journal_1", {
        body: "Kept the baseline ordinary.",
        title: "Baseline note",
      }),
    ],
    metadata: null,
    vaultRoot: "browser://vault",
  });

  const first = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "b".repeat(64),
    vault,
  });
  const second = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "c".repeat(64),
    vault,
  });

  assert.notEqual(first.source.dataVersion, second.source.dataVersion);
});

test("browser vault replica generation is content-addressed and legacy-readable", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "g".repeat(64),
    vault: createVaultReadModel({
      entities: [],
      metadata: null,
      vaultRoot: "browser://vault",
    }),
  });
  const legacyReplica: Record<string, unknown> = { ...replica };
  delete legacyReplica.generation;

  assert.equal(parseBrowserVaultReplica(legacyReplica).generation, undefined);
  assert.notEqual(
    await hashBrowserVaultReplicaData(replica),
    await hashBrowserVaultReplicaData({
      ...replica,
      generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION + 1,
    }),
  );
  assert.throws(
    () => parseBrowserVaultReplica({ ...replica, generation: 0 }),
    /generation must be a positive safe integer/u,
  );
  assert.throws(
    () => parseBrowserVaultReplica({ ...replica, generation: Number.MAX_SAFE_INTEGER + 1 }),
    /generation must be a positive safe integer/u,
  );
});

test("cooperative Browser Vault serialization matches JSON across bounded chunks", async () => {
  const shared = {
    nested: {
      value: 42,
    },
  };
  const sparse: unknown[] = [];
  sparse.length = 3;
  sparse[1] = "middle";
  const value = {
    array: [undefined, Number.NaN, () => "omitted", Symbol("omitted"), sparse],
    escaped: "line one\nline two \"quoted\" ☃",
    large: "x".repeat(20_000),
    omitted: undefined,
    rows: Array.from({ length: 2_500 }, (_entry, index) => ({ index })),
    sharedFirst: shared,
    sharedSecond: shared,
  };
  assert.equal(await stringifyJsonCooperatively(value), JSON.stringify(value));
  const chunks: Buffer[] = [];
  await writeJsonCooperatively(value, { sortKeys: true }, chunk => chunks.push(Buffer.from(chunk)));
  assert.ok(chunks.length > 1);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(await stringifyJsonCooperatively(value, { sortKeys: true })));
});

test("cooperative Browser Vault serialization preserves recursive sorted-key bytes", async () => {
  assert.equal(
    await stringifyJsonCooperatively({
      zebra: {
        delta: 4,
        alpha: 1,
      },
      alpha: [{ gamma: 3, beta: 2 }],
    }, { sortKeys: true }),
    '{"alpha":[{"beta":2,"gamma":3}],"zebra":{"alpha":1,"delta":4}}',
  );
});

test("cooperative Browser Vault serialization rejects unsupported roots and cycles", async () => {
  await assert.rejects(
    stringifyJsonCooperatively(undefined),
    new TypeError("Browser Vault replica values must be JSON serializable."),
  );

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  await assert.rejects(
    stringifyJsonCooperatively(cyclic),
    new TypeError("Browser Vault replica values must not contain cycles."),
  );
});

test("cooperative Browser Vault serialization observes cancellation", async () => {
  const controller = new AbortController();
  const reason = new DOMException("Foreground work took priority.", "AbortError");
  const serialization = stringifyJsonCooperatively(
    Array.from({ length: 20_000 }, (_entry, index) => ({ index })),
    { signal: controller.signal },
  );
  setImmediate(() => controller.abort(reason));

  await assert.rejects(serialization, (error: unknown) => error === reason);
});

test("browser vault query client freezes the exposed replica graph", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "e".repeat(64),
    vault: createVaultReadModel({
      entities: [
        createEntity("journal", "journal_1", {
          attributes: {
            mood: "steady",
          },
          body: "A stable private note.",
          title: "Private note",
        }),
      ],
      metadata: null,
      vaultRoot: "browser://vault",
    }),
  });

  const client = createBrowserVaultQueryClient(parseBrowserVaultReplica(replica));
  const entity = client.replica.entities[0];
  assert.ok(entity);

  assert.equal(Object.isFrozen(client.replica), true);
  assert.equal(Object.isFrozen(client.replica.entities), true);
  assert.equal(Object.isFrozen(entity), true);
  assert.equal(Object.isFrozen(entity.attributes), true);
  assert.throws(() => {
    entity.title = "Mutated";
  }, TypeError);
});

test("browser vault replicas validate schema", () => {
  assert.throws(
    () => parseBrowserVaultReplica({
      schema: "murph.browser-vault-replica.wrong",
    }),
    /Browser vault replica\.schema must be murph\.browser-vault-replica\./u,
  );
});

test("browser vault replicas validate and round-trip canonical experiment outcomes", async () => {
  const outcome = createExperimentOutcome();
  const replica = await createBrowserVaultReplicaFromVault({
    experimentOutcomes: [outcome],
    generatedAt: "2027-06-20T12:00:00.000Z",
    sourceBundleHash: "a".repeat(64),
    vault: createVaultReadModel({
      entities: [],
      metadata: null,
      vaultRoot: "browser://vault",
    }),
  });

  assert.deepEqual(parseBrowserVaultReplica(replica).experimentOutcomes, [outcome]);
});

test("legacy outcomes stay immutable beside current daily measurements", async () => {
  const experimentId = "exp_01ARZ3NDEKTSV4RRFFQ69G5FAW";
  const slug = "legacy-saved-time-evidence";
  const frontmatter = {
    schemaVersion: "murph.frontmatter.experiment.v1" as const,
    docType: "experiment" as const,
    experimentId,
    slug,
    title: "Legacy saved-time evidence",
    status: "completed" as const,
    startedOn: "2026-04-01",
    endedOn: "2026-04-04",
    runPlan: {
      baselineStart: "2026-04-01",
      baselineEnd: "2026-04-02",
      interventionStart: "2026-04-03",
      interventionEnd: "2026-04-04",
    },
    analysisPlan: {
      primaryBiomarkerKey: "biomarker:deep-sleep-minutes",
      desiredDirection: "increase" as const,
    },
    outcome: {
      latestOutcomeId: `${experimentId}-outcome-2026-04-04`,
      finalAnalysisStatus: "generated" as const,
    },
    outcomeRef: {
      generatedAt: "2026-04-05T12:00:00.000Z",
      outcomeId: `${experimentId}-outcome-2026-04-04`,
      relativePath: `bank/experiments/outcomes/${slug}-2026-04-04.json`,
    },
  };
  const vault = createVaultReadModel({
    entities: [
      createEntity("experiment", experimentId, {
        attributes: frontmatter,
        experimentSlug: slug,
        frontmatter,
        kind: "experiment",
        status: "completed",
        title: frontmatter.title,
      }),
    ],
    metadata: null,
    vaultRoot: "browser://legacy-saved-time-evidence",
  });
  const originalPoints = [
    ["2026-04-01", 60],
    ["2026-04-02", 62],
    ["2026-04-03", 70],
    ["2026-04-04", 72],
  ].map(([effectiveDate, value], index) => ({
    ...createMetricPoint({
      biomarkerKey: "biomarker:deep-sleep-minutes",
      effectiveDate: String(effectiveDate),
      metricKey: "deep-sleep-minutes",
      recordId: `original-${index}`,
      unit: "minutes",
      value: Number(value),
    }),
    id: `metric-point:original-${index}`,
    recordedAt: `${String(effectiveDate)}T12:00:00.000Z`,
  }));
  const analyzed = analyzeExperimentOutcome(vault, slug, {
    asOf: "2026-04-04",
    metricPoints: originalPoints,
  });
  const legacyOutcome = experimentOutcomeSchema.parse({
    ...analyzed,
    generatedAt: "2026-04-05T12:00:00.000Z",
    schema: "murph.experiment-outcome.v1",
    schemaVersion: "murph.experiment-outcome.v1",
    metricResults: analyzed.metricResults.map(({ points: _points, ...metric }) => {
      void _points;
      return metric;
    }),
  });
  const currentValues = [160, 162, 170, 172];
  const currentPoints = originalPoints.map((point, index) => {
    const value = currentValues[index];
    if (value === undefined) {
      throw new Error("Expected one current value for each original point.");
    }
    return {
      ...point,
      canonicalValue: value,
      context: {
        ...point.context,
        contributingRecordIds: [`current-${index}`],
      },
      id: `metric-point:current-${index}`,
      recordedAt: "2026-04-06T12:00:00.000Z",
      source: {
        ...point.source,
        recordId: `current-${index}`,
      },
      value,
    };
  });
  const replica = await createBrowserVaultReplica({
    experimentOutcomes: [legacyOutcome],
    generatedAt: "2026-04-07T12:00:00.000Z",
    metricPoints: currentPoints,
    sourceBundleHash: "b".repeat(64),
    vault,
  });

  const persistedOutcome = replica.experimentOutcomes?.[0];
  assert.deepEqual(persistedOutcome, legacyOutcome);
});

test("browser vault parser defaults legacy replicas without outcomes to an empty list", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2027-06-20T12:00:00.000Z",
    sourceBundleHash: "a".repeat(64),
    vault: createVaultReadModel({
      entities: [],
      metadata: null,
      vaultRoot: "browser://vault",
    }),
  });
  const legacyReplica = { ...replica };
  delete legacyReplica.experimentOutcomes;
  delete legacyReplica.hasLabBiomarkers;

  assert.deepEqual(parseBrowserVaultReplica(legacyReplica).experimentOutcomes, []);
  assert.equal(parseBrowserVaultReplica(legacyReplica).hasLabBiomarkers, false);
});

test("browser vault replicas omit run cards and drop them from older producers", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2027-06-20T12:00:00.000Z",
    sourceBundleHash: "a".repeat(64),
    vault: createVaultReadModel({
      entities: [],
      metadata: null,
      vaultRoot: "browser://vault",
    }),
  });
  assert.equal("experimentRunCards" in replica, false);

  const olderProducerReplica = {
    ...replica,
    experimentRunCards: [{ schema: "murph.browser-vault.experiment-run-card.v1" }],
  };
  assert.equal(
    "experimentRunCards" in parseBrowserVaultReplica(olderProducerReplica),
    false,
  );
});

test("browser vault replica keeps metric adherence targets", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "c".repeat(64),
    vault: createVaultReadModel({
      entities: [
        createEntity("experiment", "exp_adherence", {
          frontmatter: {
            runPlan: {
              baselineStart: "2026-04-01",
              baselineEnd: "2026-04-07",
              interventionStart: "2026-04-08",
              interventionEnd: "2026-04-14",
              adherenceTargets: [
                {
                  targetId: "sauna",
                  label: "Sauna",
                  phase: "intervention",
                  calendar: {
                    kind: "daily",
                    timeZone: "America/New_York",
                  },
                  evidence: {
                    kind: "linkedEventCount",
                    eventKind: "intervention_session",
                    missing: "missed_after_grace",
                  },
                },
                {
                  targetId: "steps",
                  label: "Step floor",
                  phase: "intervention",
                  calendar: {
                    kind: "daily",
                    timeZone: "America/New_York",
                  },
                  evidence: {
                    kind: "metricThreshold",
                    metricKey: "steps",
                    op: ">=",
                    value: 8000,
                    missing: "unknown",
                  },
                },
              ],
            },
          },
        }),
      ],
      metadata: null,
      vaultRoot: "browser://vault",
    }),
  });

  const experiment = parseBrowserVaultReplica(replica).entities[0];
  const runPlan = experiment?.attributes.runPlan;
  assert.ok(runPlan && typeof runPlan === "object" && !Array.isArray(runPlan));
  const targets = (runPlan as Record<string, unknown>).adherenceTargets;
  assert.ok(Array.isArray(targets));
  assert.equal(targets.length, 2);
  assert.equal((targets[0] as Record<string, unknown>).targetId, "sauna");
  assert.equal((targets[1] as Record<string, unknown>).targetId, "steps");
});

test("browser vault replica does not request custom metric rows for unsupported adherence targets", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "d".repeat(64),
    vault: createVaultReadModel({
      entities: [
        createEntity("experiment", "exp_custom_metric_adherence", {
          frontmatter: {
            runPlan: {
              baselineStart: "2026-04-01",
              baselineEnd: "2026-04-07",
              interventionStart: "2026-04-08",
              interventionEnd: "2026-04-14",
              adherenceTargets: [{
                targetId: "custom-score",
                label: "Custom score",
                phase: "intervention",
                calendar: {
                  kind: "daily",
                  timeZone: "UTC",
                },
                evidence: {
                  kind: "metricThreshold",
                  metricKey: "custom-reaction-time",
                  op: "<=",
                  value: 300,
                  missing: "unknown",
                },
              }],
            },
          },
        }),
        createEntity("sample", "smp_custom_reaction_time", {
          attributes: {
            metric: "custom-reaction-time",
            source: "manual",
            unit: "ms",
            value: 280,
          },
          kind: "metric_sample",
          occurredAt: "2026-04-08T08:00:00.000Z",
          path: "ledger/metric-samples/custom-reaction-time/2026/2026-04.jsonl",
          stream: "custom-reaction-time",
        }),
      ],
      metadata: null,
      vaultRoot: "browser://vault",
    }),
  });

  assert.equal(replica.metricRows.some((row) =>
    row.metricKey === "custom-reaction-time" &&
    row.recordIds.includes("smp_custom_reaction_time")
  ), false);
});

test("browser vault replica keeps old anchored metric points by contributing record id", async () => {
  const replica = await createBrowserVaultReplica({
    generatedAt: "2026-06-01T12:00:00.000Z",
    metricPoints: [
      createMetricPoint({
        biomarkerKey: "biomarker:resting-heart-rate",
        contributingRecordIds: ["sample_anchor_rhr_baseline"],
        effectiveDate: "2025-01-01",
        metricKey: "resting-heart-rate",
        recordId: "summary_rhr_baseline",
        unit: "bpm",
        value: 62,
      }),
    ],
    sourceBundleHash: "d".repeat(64),
    vault: createVaultReadModel({
      entities: [
        createEntity("experiment", "exp_anchor_rhr", {
          frontmatter: {
            analysisPlan: {
              primaryBiomarkerKey: "biomarker:resting-heart-rate",
              measurementAnchors: [{
                role: "baseline",
                kind: "wearable_summary",
                recordId: "sample_anchor_rhr_baseline",
                biomarkerKeys: ["biomarker:resting-heart-rate"],
              }],
            },
            runPlan: {
              baselineStart: "2026-05-01",
              baselineEnd: "2026-05-07",
              interventionStart: "2026-05-08",
              interventionEnd: "2026-05-14",
            },
          },
          kind: "experiment",
        }),
      ],
      metadata: null,
      vaultRoot: "browser://vault",
    }),
  });

  const row = replica.metricRows.find((entry) => entry.metricKey === "resting-heart-rate");
  assert.ok(row);
  assert.equal(row.date, "2025-01-01");
  assert.equal(row.recordIds.includes("sample_anchor_rhr_baseline"), true);
});

test("browser vault replica projects experiment event fields only for relevant event kinds", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "d".repeat(64),
    vault: createVaultReadModel({
      entities: [
        createEntity("event", "evt_session", {
          attributes: {
            afterExercise: true,
            confounders: {
              travel: true,
              trainingLoad: "heavy",
            },
            durationMinutes: 18,
            effectiveProtocolSnapshot: {
              doseSignature: "Sensitive generic snapshot should not be projected.",
            },
            experimentId: "exp_sauna",
            experimentSlug: "sauna-rhr",
            externalId: "provider-session-1",
            externalRef: {
              resourceId: "provider-session-1",
              system: "provider",
            },
            interventionType: "dry-sauna",
            markdownBody: "# Raw note",
            note: "Felt lightheaded near the end.",
            protocolId: "prot_sauna",
            provenance: {
              importedFrom: "provider",
            },
            rawProvenance: {
              payloadId: "raw-1",
            },
            regimenId: "reg_sauna",
            runPlan: {
              interventionStart: "2026-04-20",
            },
            scheduledLocalDate: "2026-04-20",
            sessionStatus: "partial",
            sessionLocalDate: "2026-04-20",
            source: "manual",
            summary: "Generic event summary should not be projected.",
            symptoms: ["lightheaded"],
            temperatureC: 88,
            timing: "evening",
          },
          body: "# Session note\n\nFelt lightheaded near the end.",
          experimentSlug: "sauna-rhr",
          kind: "intervention_session",
          links: [
            {
              targetId: "reg_sauna",
              type: "related_to",
            },
          ],
          lookupIds: ["provider-session-1", "reg_sauna"],
          primaryLookupId: "provider-session-1",
          tags: ["dry-sauna", "lightheaded"],
          title: "Dry sauna 25 minutes lightheaded",
        }),
        createEntity("event", "evt_context", {
          attributes: {
            contextType: "travel",
            experimentId: "exp_sauna",
            experimentSlug: "sauna-rhr",
            externalId: "provider-context-1",
            note: "Travel day.",
            providerRef: "provider-context-1",
            rawProvenance: {
              payloadId: "raw-2",
            },
            severity: "potential_confounder",
            summary: "Context summary should not be projected.",
          },
          body: "# Context note\n\nTravel day.",
          experimentSlug: "sauna-rhr",
          kind: "experiment_context",
          links: [
            {
              targetId: "provider-context-1",
              type: "related_to",
            },
          ],
          lookupIds: ["provider-context-1"],
          primaryLookupId: "provider-context-1",
          tags: ["travel"],
          title: "Travel day",
        }),
        createEntity("event", "evt_activity", {
          attributes: {
            afterExercise: true,
            contextType: "training",
            durationMinutes: 45,
            experimentId: "exp_sauna",
            experimentSlug: "sauna-rhr",
            externalId: "activity-1",
            interventionType: "running",
            severity: "info",
            source: "device",
            symptoms: ["sore"],
          },
          body: "# Activity note\n\nUnrelated activity details.",
          kind: "activity_session",
          tags: ["morning-run"],
          title: "Morning run",
        }),
        createEntity("journal", "journal_structured_keys", {
          attributes: {
            contextType: "travel",
            durationMinutes: 10,
            experimentId: "exp_sauna",
            experimentSlug: "sauna-rhr",
            interventionType: "dry-sauna",
            sessionStatus: "completed",
          },
          title: "Journal note with structured-looking keys",
        }),
      ],
      metadata: {
        title: "Browser vault event projection fixture",
      },
      vaultRoot: "browser://vault",
    }),
  });

  const client = createBrowserVaultQueryClient(parseBrowserVaultReplica(replica));
  const session = client.entities.get("evt_session");
  const context = client.entities.get("evt_context");
  const activity = client.entities.get("evt_activity");
  const journal = client.entities.get("journal_structured_keys");

  assert.ok(session);
  assert.deepEqual(session.attributes, {
    afterExercise: true,
    confounders: {
      travel: true,
      trainingLoad: "heavy",
    },
    experimentId: "exp_sauna",
    experimentSlug: "sauna-rhr",
    interventionType: "dry-sauna",
    note: "Felt lightheaded near the end.",
    protocolId: "prot_sauna",
    scheduledLocalDate: "2026-04-20",
    sessionStatus: "partial",
    sessionLocalDate: "2026-04-20",
    source: "manual",
    symptoms: ["lightheaded"],
  });
  assert.equal(Object.hasOwn(session.attributes, "durationMinutes"), false);
  assert.equal(Object.hasOwn(session.attributes, "regimenId"), false);
  assert.equal(Object.hasOwn(session.attributes, "temperatureC"), false);
  assert.equal(Object.hasOwn(session.attributes, "timing"), false);
  assert.equal(Object.hasOwn(session.attributes, "markdownBody"), false);
  assert.equal(Object.hasOwn(session.attributes, "externalId"), false);
  assert.equal(Object.hasOwn(session.attributes, "externalRef"), false);
  assert.equal(Object.hasOwn(session.attributes, "provenance"), false);
  assert.equal(Object.hasOwn(session.attributes, "rawProvenance"), false);
  assert.equal(Object.hasOwn(session.attributes, "effectiveProtocolSnapshot"), false);
  assert.equal(Object.hasOwn(session.attributes, "runPlan"), false);
  assert.equal(Object.hasOwn(session.attributes, "summary"), false);
  assert.equal(session.bodyPreview, null);
  assert.deepEqual(session.links, []);
  assert.deepEqual(session.lookupIds, ["evt_session"]);
  assert.deepEqual(session.tags, []);
  assert.equal(session.title, null);

  assert.ok(context);
  assert.deepEqual(context.attributes, {
    contextType: "travel",
    experimentId: "exp_sauna",
    experimentSlug: "sauna-rhr",
    note: "Travel day.",
    severity: "potential_confounder",
  });
  assert.equal(Object.hasOwn(context.attributes, "externalId"), false);
  assert.equal(Object.hasOwn(context.attributes, "providerRef"), false);
  assert.equal(Object.hasOwn(context.attributes, "rawProvenance"), false);
  assert.equal(Object.hasOwn(context.attributes, "summary"), false);
  assert.equal(context.bodyPreview, null);
  assert.deepEqual(context.links, []);
  assert.deepEqual(context.lookupIds, ["evt_context"]);
  assert.deepEqual(context.tags, []);
  assert.equal(context.title, null);

  assert.ok(activity);
  assert.deepEqual(activity.attributes, { activityKind: "running", source: "device" });
  assert.equal(activity.bodyPreview, null);
  assert.deepEqual(activity.links, []);
  assert.deepEqual(activity.lookupIds, ["evt_activity"]);
  assert.deepEqual(activity.tags, []);
  assert.equal(activity.title, null);

  const timelineTitlesByEntityId = new Map(
    client.replica.timelineRows.map((row) => [row.entityId, row.title]),
  );
  assert.equal(timelineTitlesByEntityId.get("evt_session"), "Intervention session");
  assert.equal(timelineTitlesByEntityId.get("evt_context"), "Experiment context");
  assert.equal(timelineTitlesByEntityId.get("evt_activity"), "Event");

  const timelineTagsByEntityId = new Map(
    client.replica.timelineRows.map((row) => [row.entityId, row.tags]),
  );
  assert.deepEqual(timelineTagsByEntityId.get("evt_session"), []);
  assert.deepEqual(timelineTagsByEntityId.get("evt_context"), []);
  assert.deepEqual(timelineTagsByEntityId.get("evt_activity"), []);

  assert.deepEqual(client.search("sauna", { families: ["event"] }), []);
  assert.deepEqual(client.search("lightheaded", { families: ["event"] }), []);
  assert.deepEqual(client.search("travel", { families: ["event"] }), []);
  assert.deepEqual(client.search("run", { families: ["event"] }), []);

  assert.ok(journal);
  assert.deepEqual(journal.attributes, {});
});

function createExperimentOutcome(): ExperimentOutcome {
  return {
    adherenceSummary: {
      completedSessions: 4,
      minimumUsefulSessions: 3,
      status: "met_target",
      targetSessions: 4,
    },
    asOf: "2026-04-20",
    commonsProtocolRef: null,
    conclusion: {
      caveats: ["A travel day overlapped the intervention window."],
      headline: "Resting heart rate moved lower",
      plainLanguage: "The saved analysis found a lower intervention average.",
    },
    confidence: {
      level: "medium",
      reasons: ["One intervention day overlapped travel."],
    },
    confounders: ["Travel"],
    effectiveProtocolSnapshot: null,
    experiment: {
      id: "exp_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      slug: "light-morning-walk",
      status: "completed",
      title: "Morning walk",
    },
    generatedAt: "2026-04-20T12:00:00.000Z",
    metricResults: [],
    outcomeId: "outcome_exp_1",
    protocolRef: null,
    schemaVersion: "murph.experiment-outcome.v1",
    windows: {
      baselineEnd: "2026-04-07",
      baselineStart: "2026-04-01",
      interventionEnd: "2026-04-20",
      interventionStart: "2026-04-08",
    },
  };
}

function createEntity(
  family: BrowserVaultEntity["family"],
  entityId: string,
  overrides: Partial<BrowserVaultEntity> = {},
): BrowserVaultEntity {
  const title = overrides.title ?? entityId;
  const kind = overrides.kind ?? `${family}_entry`;
  const stream = overrides.stream ?? null;
  const lookupId = overrides.primaryLookupId ?? entityId;

  return {
    attributes: overrides.attributes ?? {},
    body: overrides.body ?? null,
    date: overrides.date ?? "2026-04-20",
    entityId,
    experimentSlug: overrides.experimentSlug ?? null,
    family,
    frontmatter: overrides.frontmatter ?? null,
    kind,
    links: overrides.links ?? [],
    lookupIds: overrides.lookupIds ?? [lookupId],
    occurredAt: overrides.occurredAt ?? "2026-04-20T00:00:00.000Z",
    path: overrides.path ?? `history/${family}/${entityId}.md`,
    primaryLookupId: lookupId,
    recordClass: overrides.recordClass ?? resolveRecordClass(family),
    relatedIds: overrides.relatedIds ?? [],
    status: overrides.status ?? null,
    stream,
    tags: overrides.tags ?? [],
    title,
  };
}

function createMetricPoint(input: {
  biomarkerKey: string | null;
  contributingRecordIds?: readonly string[];
  effectiveDate: string;
  metricKey: string;
  recordId: string;
  unit: string;
  value: number;
}): MetricPoint {
  return {
    biomarkerKey: input.biomarkerKey,
    canonicalUnit: input.unit,
    canonicalValue: input.value,
    comparator: null,
    confidence: "medium",
    context: input.contributingRecordIds
      ? { contributingRecordIds: input.contributingRecordIds.slice() }
      : {},
    effectiveDate: input.effectiveDate,
    grain: "day",
    id: `metric-point:${input.metricKey}:${input.effectiveDate}`,
    metricKey: input.metricKey,
    observedAt: `${input.effectiveDate}T00:00:00.000Z`,
    provenance: {
      dataOrigin: null,
      externalRef: null,
      labName: null,
      provider: null,
      rawRefs: [],
      sourceLabel: "Wearable summary",
    },
    recordedAt: null,
    reportedAt: null,
    schemaVersion: "murph.metric-point.v1",
    source: {
      family: "derived",
      kind: "wearable-summary",
      path: "",
      recordId: input.recordId,
      resultIndex: null,
    },
    statistic: "value",
    textValue: null,
    unit: input.unit,
    value: input.value,
  };
}

function resolveRecordClass(family: BrowserVaultEntity["family"]): BrowserVaultEntity["recordClass"] {
  switch (family) {
    case "assessment":
      return "snapshot";
    case "event":
      return "ledger";
    case "experiment":
    case "habitat":
      return "bank";
    case "journal":
      return "ledger";
    case "sample":
      return "sample";
    default:
      throw new Error(`Unsupported browser-vault test family: ${family}`);
  }
}

test("browser vault replica creation emits Junction blood oxygen aggregate rows", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-22T12:00:00.000Z",
    sourceBundleHash: "f".repeat(64),
    vault: createVaultReadModel({
      entities: [
        createEntity("event", "evt_junction_spo2_mean", {
          attributes: {
            dataOrigin: { sourceProviderSlug: "garmin", sourceType: "watch" },
            externalRef: {
              facet: "spo2",
              resourceId: "blood-oxygen-2026-04-22",
              resourceType: "junction-garmin-blood-oxygen",
              system: "junction",
            },
            metric: "spo2",
            observationGrain: "daily_timeseries_aggregate",
            sampleCount: 3,
            unit: "%",
            value: 95.9333,
          },
          date: "2026-04-22",
          kind: "observation",
          occurredAt: "2026-04-22T08:15:00.000Z",
          title: "Junction blood oxygen average",
        }),
        createEntity("event", "evt_junction_spo2_min", {
          attributes: {
            dataOrigin: { sourceProviderSlug: "garmin", sourceType: "watch" },
            externalRef: {
              facet: "lowest-spo2",
              resourceId: "blood-oxygen-2026-04-22",
              resourceType: "junction-garmin-blood-oxygen",
              system: "junction",
            },
            metric: "lowest-spo2",
            minObservedAt: "2026-04-22T07:45:00.000Z",
            observationGrain: "daily_timeseries_aggregate",
            sampleCount: 3,
            unit: "%",
            value: 92.5,
          },
          date: "2026-04-22",
          kind: "observation",
          occurredAt: "2026-04-22T08:15:00.000Z",
          title: "Junction blood oxygen minimum",
        }),
      ],
      metadata: { title: "Junction blood oxygen browser vault" },
      vaultRoot: "browser://junction-spo2",
    }),
  });
  const client = createBrowserVaultQueryClient(parseBrowserVaultReplica(replica));

  assert.equal(replica.metricRows.some((row) =>
    row.metricKey === "spo2"
    && row.biomarkerKey === "biomarker:blood-oxygen-spo2"
    && row.value === 95.9333
  ), true);
  assert.equal(replica.metricRows.some((row) =>
    row.metricKey === "lowest-spo2"
    && row.biomarkerKey === "biomarker:blood-oxygen-spo2"
    && row.value === 92.5
  ), true);
  assert.equal(replica.metricSelectionRows.some((row) =>
    row.metricKey === "spo2"
    && row.biomarkerKey === "biomarker:blood-oxygen-spo2"
    && row.value === 95.9333
  ), true);
  assert.equal(replica.metricSelectionRows.some((row) =>
    row.metricKey === "lowest-spo2"
    && row.biomarkerKey === "biomarker:blood-oxygen-spo2"
    && row.value === 92.5
  ), true);
  assert.equal(client.metricSelections.getByBiomarker("biomarker:blood-oxygen-spo2")?.metricKey, "spo2");
  assert.equal(client.metricSelections.get("lowest-spo2")?.metricKey, "lowest-spo2");
});

test("browser vault replica excludes dense provider observations but keeps display-grade facts", async () => {
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2026-04-20T12:00:00.000Z",
    sourceBundleHash: "f".repeat(64),
    vault: createVaultReadModel({
      entities: [
        createEntity("event", "evt_raw_device_point", {
          attributes: {
            metric: "heart-rate",
            source: "device",
            unit: "bpm",
            value: 72,
          },
          kind: "observation",
          title: "Raw heart-rate point",
        }),
        createEntity("event", "evt_raw_import_point", {
          attributes: {
            metric: "resting-heart-rate",
            source: "import",
            unit: "bpm",
            value: 59,
          },
          kind: "observation",
          title: "Raw imported resting heart-rate point",
        }),
        createEntity("event", "evt_display_device_fact", {
          attributes: {
            metric: "readiness-score",
            queryVisibility: "default",
            source: "device",
            unit: "score",
            value: 8,
          },
          kind: "observation",
          title: "Readiness fact",
        }),
      ],
      metadata: { title: "Browser dense observation vault" },
      vaultRoot: "browser://dense-observations",
    }),
  });

  const client = createBrowserVaultQueryClient(parseBrowserVaultReplica(replica));
  const observationSearchRows = client.search("observation");

  assert.equal(client.entities.get("evt_raw_device_point"), null);
  assert.equal(client.entities.get("evt_raw_import_point"), null);
  assert.equal(client.entities.get("evt_display_device_fact")?.id, "evt_display_device_fact");
  assert.equal(observationSearchRows.some((row) => row.entityId === "evt_raw_device_point"), false);
  assert.equal(observationSearchRows.some((row) => row.entityId === "evt_raw_import_point"), false);
  assert.equal(observationSearchRows.some((row) => row.entityId === "evt_display_device_fact"), true);
  assert.equal(replica.timelineRows.some((row) => row.id === "evt_raw_device_point"), false);
  assert.equal(replica.timelineRows.some((row) => row.id === "evt_raw_import_point"), false);
  assert.equal(replica.timelineRows.some((row) => row.id === "evt_display_device_fact"), true);
});

test("current height selects the latest eligible local date", async () => {
  const metricPoints = ["2026-04-20", "2026-04-21"].map((effectiveDate, index) =>
    createMetricPoint({ biomarkerKey: null, effectiveDate, metricKey: "body-height",
      recordId: `height-${index}`, unit: "cm", value: 174 + index }));
  const replica = await createBrowserVaultReplica({
    generatedAt: "2026-04-21T01:00:00Z", metricPoints, sourceBundleHash: "height-selection",
    vault: createVaultReadModel({ vaultRoot: "browser://fixture", metadata: { timezone: "America/Denver" }, entities: [] }),
  });
  assert.equal(replica.metricSelectionRows.find(row => row.metricKey === "body-height")?.effectiveDate, "2026-04-20");
});

test("private core keeps selected sleep instants across DST and only projects recognized check-ins", async () => {
  const checkIn = { id: "ea06613a-a58a-446d-8233-db34a9738ed3", date: "2028-11-04",
    response: { instrument: "you-answer", instrumentVersion: 1, answer: { key: "whoopZones", value: "notSure" } } };
  const startAt = "2028-11-05T04:00:00.000Z", endAt = "2028-11-05T12:00:00.000Z";
  const timeZone = "America/New_York";
  const replica = await createBrowserVaultReplicaFromVault({
    generatedAt: "2028-11-06T00:00:00.000Z", sourceBundleHash: "c".repeat(64),
    vault: createVaultReadModel({ vaultRoot: "browser://synthetic", metadata: { timezone: timeZone }, entities: [
      createEntity("event", "synthetic-sleep", { kind: "sleep_session", occurredAt: startAt, date: "2028-11-05",
        attributes: { startAt, endAt, timeZone, durationMinutes: 480, sleepType: "main_sleep",
          externalRef: { system: "oura", resourceType: "sleep", resourceId: "synthetic-night" } } }),
      createEntity("event", "synthetic-bp", { kind: "measurement", occurredAt: startAt, attributes: {
        dayKey: "2028-11-04", source: "manual", measurements: [{ metric: "diastolic-blood-pressure", value: 71, unit: "mmHg", qualifiers: { setting: "home", validated: true } }],
      } }),
      createEntity("assessment", "asmt_check", { attributes: { source: "manual", questionnaireSlug: "you-answer-v1", responses: checkIn } }),
      createEntity("assessment", "asmt_other", { attributes: { source: "manual", questionnaireSlug: "intake", responses: { other: 1 } } }),
    ] }),
  });
  const decoded = parseBrowserVaultReplica(replica);
  assert.deepEqual(decoded.sleepTimingProviders, {"2028-11-05":"oura"});
  assert.deepEqual(decoded.sleepTiming, [{ date: "2028-11-05", startAt, endAt, timeZone }]);
  assert.deepEqual(decoded.entities.find(row => row.id === "asmt_check")?.attributes.checkIn, checkIn);
  assert.equal(decoded.entities.find(row => row.id === "asmt_other")?.attributes.responses, undefined);
  assert.ok(decoded.metricRows.some(row => row.metricKey === "diastolic-blood-pressure" && row.date === "2028-11-04" && row.value === 71));
  assert.deepEqual(decoded.metricRows.find(row => row.metricKey === "diastolic-blood-pressure")?.context.qualifiers, { setting: "home", validated: true });
  const { sleepTiming, ...legacy } = replica;
  assert.ok(sleepTiming);
  assert.equal(parseBrowserVaultReplica(legacy).sleepTiming, undefined);
});

test("workout projection preserves same-record evidence and distinguishes a native alias", async () => {
  function session(system: string, provider: string, version: string, id = system) {
    return createEntity("event", id, { kind: "activity_session", attributes: {
      source: "device", activityType: id === "deleted-strap" ? "cycling" : "running", externalRef: { system, resourceType: "workout", resourceId: id, version: "2026-04-20T11:00:00Z" },
      distanceKm: 4.1, dataOrigin: { normalizerVersion: version, sourceProviderSlug: provider },
      workout: { sport: "running", sourceWorkoutId: "track", startedAt: "2026-04-20T10:00:00Z",
        endedAt: "2026-04-20T10:31:00Z", movingTimeMinutes: system === "whoop" ? 0 : 29.5 },
    } });
  }
  const replica = await createBrowserVaultReplicaFromVault({ generatedAt: "2026-04-20T12:00:00Z", sourceBundleHash: "a".repeat(64),
    vault: createVaultReadModel({ vaultRoot: "browser://vault", entities: [
      session("junction","whoop-v2","junction-workout.v2"), session("whoop","whoop","whoop-typed-workout.v1"),
      session("junction","google_health","junction-workout.v2","second-instrument"),
      session("junction","apple_health_kit","junction-workout.v2","third-instrument"),
      ...["garmin", "oura", "polar"].map(provider => session("junction", provider, "junction-workout.v2", provider+"-watch")),
      session("junction","whoop","junction-reported-run.v1","old-report"),
      session("oura","oura","oura-workout.v1","removed"),
      session("whoop","whoop","whoop-typed-workout.v1","deleted-strap"),
      createEntity("event","strap-tombstone",{kind:"observation", attributes: { metric:"external-resource-deleted", source:"device",
        externalRef:{system:"whoop",resourceType:"workout",resourceId:"deleted-strap",facet:"deleted",version:"2026-04-20T11:30:00Z"} }}),
      ...["removed","oura"].map(id => createEntity("event", "deletion-"+id, { kind: "observation", attributes: {
        metric: "external-resource-deleted", source: "device", externalRef: { system: "oura", resourceType: "workout", resourceId: id,
          facet: "deleted", version: id === "removed" ? "2026-04-20T11:00:00Z" : "2026-04-20T10:40:00Z" },
      } })),
      session("oura","oura","oura-workout.v1"), session("unverified","garmin","junction-normalizer.v1"),
    ] }) });
  const rows = createBrowserVaultQueryClient(parseBrowserVaultReplica(replica)).entities.list({ kinds: ["activity_session"] });
  const forId = (id: string) => rows.find(r => r.id === id)?.attributes.typedWorkout;
  const key = (system: string,id: string) => createHash("sha256").update(JSON.stringify([system,"workout",id,null])).digest("hex");
  const common = { provider: "whoop", kind: "running",  start: "2026-04-20T10:00:00Z",
    end: "2026-04-20T10:31:00Z",  distance_m: 4100 };
  assert.deepEqual(forId("junction"), { ...common, sourceId: key("junction","junction"), movingMs:1770000 });
  assert.deepEqual(forId("second-instrument"), { ...common, provider: "fitbit", sourceId: key("junction","second-instrument"), movingMs:1770000 });
  assert.deepEqual(forId("third-instrument"), { ...common, provider: "apple", sourceId: key("junction","third-instrument"), movingMs:1770000 });
  for (const provider of ["garmin", "oura", "polar"]) {
    assert.deepEqual(forId(provider+"-watch"), {...common, provider, sourceId: key("junction", provider+"-watch"), movingMs: 1770000});
  }
  assert.deepEqual(forId("old-report"), {...common, sourceId: key("junction", "old-report"), movingMs: null});
  assert.equal(forId("removed"), undefined);
  assert.equal(forId("deleted-strap"), undefined);
  assert.deepEqual(forId("whoop"), { ...common, sourceId: key("whoop","whoop"), movingMs:null, corroborationRequired: true });
  assert.deepEqual(forId("oura"), { ...common, sourceId: key("oura","oura"), provider: "oura", movingMs:null });
  assert.equal(forId("unverified"), undefined);
});
