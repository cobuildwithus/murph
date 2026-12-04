import { createWearableSummaryEncoder } from "../src/projection/wearable-summary-shapes.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test, vi } from "vitest";
import * as core from "@murphai/core";
import * as runtimeState from "@murphai/runtime-state/node";
import * as freshness from "../src/projection/freshness.ts";
import * as shapeStore from "../src/projection/wearable-summary-shapes.ts";
import * as ordinaryRuntime from "../src/query-projection.ts";
import * as wearables from "../src/wearables.ts";
import { CURRENT_VAULT_FORMAT_VERSION } from "@murphai/contracts";
import { CANONICAL_WRITE_LOCK_DIRECTORY, withCanonicalWriteLock } from "@murphai/core";
import {
  getQueryProjectionStatus,
  rebuildQueryProjection,
  searchVaultRuntime,
  summarizeWearableSourceHealthRuntime,
} from "../src/query-projection.ts";
import { summarizeWearableSourceHealthFromBundle, type WearableSummaryFilters } from "../src/wearables.ts";
import { readVaultSourceStrict } from "../src/vault-source.ts";
import { composePublicWearableSummaryBundleFromStoredRows } from "../src/projection/wearable-summary-compose.ts";
import {
  currentQueryProjectionLocation,
  isCurrentQueryProjectionSection,
  queryProjectionSectionPath,
  type QueryProjectionSection,
  QUERY_PROJECTION_SECTION_NAMES,
  QUERY_PROJECTION_SQLITE_VERSION,
} from "../src/projection/schema.ts";
import { readFreshQueryProjectionSections } from "../src/projection/freshness.ts";
import * as rebuild from "../src/projection/rebuild.ts";
import * as metrics from "../src/metrics/projection.ts";
import * as metricPoints from "../src/metrics/index.ts";
import * as sampleSummaries from "../src/summaries.ts";
import * as search from "../src/search-shared.ts";
import * as metricStore from "../src/projection/metric-store.ts";
import * as entityStore from "../src/projection/entity-store.ts";
import * as searchStore from "../src/projection/search-store.ts";
import * as wearableStore from "../src/projection/wearable-summary-store.ts";
import * as projector from "../src/projection/wearable-summary-projector.ts";
import * as codec from "../src/projection/wearable-summary-stored-codec.ts";
import * as publicJson from "../src/projection/wearable-summary-public-json.ts";
import * as source from "../src/vault-source.ts";
import * as candidates from "../src/wearables/candidates.ts";
import * as schema from "../src/projection/schema.ts";
import { normalizeCliTiming, type CliTiming, type CliTimingPhase } from "@murphai/runtime-state/cli-timing";
import { timeCliDispatch, withCliTiming } from "@murphai/runtime-state/node/cli-timing";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function observation(id: string, provider: string | undefined, date: string, metric: string, value: number, unit: string) {
  return {
    schemaVersion: "murph.event.v1", id, kind: "observation", dayKey: date,
    occurredAt: `${date}T07:00:00Z`, recordedAt: `${date}T08:00:00Z`,
    source: "device", title: "Synthetic private title", metric, value, unit,
    externalRef: { system: provider, resourceType: "daily", resourceId: id },
    rawRefs: ["raw/private-fixture.json"], lifecycle: { revision: 1 },
  };
}

async function fixture(empty = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wearable-source-query-"));
  roots.push(root);
  const shard = path.join(root, "ledger/events/2026/2026-05.jsonl");
  await mkdir(path.dirname(shard), { recursive: true });
  await writeFile(path.join(root, "vault.json"), JSON.stringify({
    formatVersion: CURRENT_VAULT_FORMAT_VERSION,
    vaultId: "vault_01JNV40W8VFYQ2H7CMJY5A9R4K",
    createdAt: "2026-01-01T00:00:00Z", title: "Synthetic source health", timezone: "UTC",
  }));
  const events = empty ? [] : [
    observation("evt_garmin_steps", "garmin", "2026-05-01", "steps", 8000, "count"),
    observation("evt_garmin_weight", "garmin", "2026-05-01", "weightKg", 75, "kg"),
    observation("evt_garmin_hrv", "garmin", "2026-05-01", "hrv", 50, "ms"),
    observation("evt_garmin_sleep", "garmin", "2026-05-02", "totalSleepMinutes", 450, "minutes"),
    observation("evt_oura_steps", "oura", "2026-05-01", "steps", 7100, "count"),
    observation("evt_oura_sleep", "oura", "2026-05-04", "totalSleepMinutes", 480, "minutes"),
    observation("evt_unknown_steps", undefined, "2026-05-03", "steps", 3200, "count"),
    observation("evt_future_steps", "future_ring", "2026-05-03", "steps", 4000, "count"),
  ];
  await writeFile(shard, events.map(event => JSON.stringify(event)).join("\n") + (events.length ? "\n" : ""));
  return { root, shard, events };
}

// Reference is the existing full stored projection, not a copy of health logic.
function storedOracle(root: string, filters: WearableSummaryFilters) {
  const rows = wearableStore.readWearableSummaryRows(currentQueryProjectionLocation(root), { providers: filters.providers });
  return summarizeWearableSourceHealthFromBundle(
    composePublicWearableSummaryBundleFromStoredRows(rows, filters), filters,
  );
}

const filterCases: WearableSummaryFilters[] = [
  {}, { providers: [] }, { providers: ["", "  "] }, { providers: ["missing"] },
  { providers: ["garmin"] }, { providers: ["oura", "garmin"] },
  { providers: [" GARMIN ", "garmin", "missing"] },
  { providers: ["unknown"] }, { providers: ["future_ring"] },
  { date: "2026-05-01" }, { date: "2026-05-03", providers: ["oura", "garmin"] },
  { from: "2026-05-02", to: "2026-05-04" },
  { from: "2026-05-02", to: "2026-05-02", providers: ["garmin"] },
  { from: "2026-05-04", to: "2026-05-01" }, { date: "2030-01-01" },
  { limit: 1 }, { limit: 0 }, { limit: -1 }, { limit: 1.5 },
];

const globalTables = [
  "query_entities", "query_metric_points", "query_metric_payloads", "query_metric_targets",
  "query_search_document", "query_search_fts",
] as const;

function inspectProjection(root: string) {
  const location = currentQueryProjectionLocation(root);
  const global = new Map<string, unknown[]>();
  const globalMeta: unknown[] = [];
  for (const section of ["entities", "metrics"] as const) {
    const file = queryProjectionSectionPath(location, section);
    if (!existsSync(file)) continue;
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      for (const table of globalTables) {
        if (database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
          global.set(table, database.prepare(table === "query_metric_points"
            ? "SELECT * FROM query_metric_points ORDER BY metric_key, effective_date DESC, observed_at DESC, id"
            : `SELECT rowid, * FROM ${table} ORDER BY rowid`).all());
        }
      }
      globalMeta.push({ section, meta: database.prepare("SELECT * FROM query_meta ORDER BY key").all() });
    } finally { database.close(); }
  }
  const database = schema.openQueryProjectionSection(location, "wearables");
  try {
    return {
      globalTables: globalTables.filter(table => global.has(table)),
      currentSchema: isCurrentQueryProjectionSection(database),
      global: globalTables.map(table => global.get(table) ?? []),
      globalMeta,
      wearableMeta: database.prepare("SELECT value FROM query_meta WHERE key = 'source_manifest'").get()?.value,
      wearable: database.prepare("SELECT * FROM query_wearable_summaries ORDER BY id").all(),
      shapes: database.prepare("SELECT * FROM query_wearable_summary_shapes ORDER BY shape_id").all(),
    };
  } finally { database.close(); }
}

function executeSql(root: string, sql: string, section: QueryProjectionSection = "wearables") {
  const database = new DatabaseSync(queryProjectionSectionPath(currentQueryProjectionLocation(root), section));
  try { database.exec(sql); } finally { database.close(); }
}

async function assertWearablesFresh(root: string) {
  assert.equal((await readFreshQueryProjectionSections(
    currentQueryProjectionLocation(root), await source.listCanonicalSourceManifest(root),
  )).has("wearables"), true);
}

async function publishAllStaleSections(root: string) {
  await rebuild.publishQueryProjectionSections(root, QUERY_PROJECTION_SECTION_NAMES, () => undefined);
}

async function forceFullReference(root: string) {
  // Force independent full materialization rather than reusing the candidate's
  // partial publication. The oracle still uses ordinary stored composition.
  executeSql(root, "DELETE FROM query_meta WHERE key = 'source_manifest'");
  await rebuildQueryProjection(root);
}

for (const empty of [false, true]) {
  test(`partial, repeated, full and invalidated reads equal the full stored oracle (empty=${empty})`, async () => {
    const { root, shard, events } = await fixture(empty);
    const cold = await Promise.all(filterCases.map(filters => summarizeWearableSourceHealthRuntime(root, filters)));
    const initial = inspectProjection(root);
    assert.equal(initial.currentSchema, true);
    assert.deepEqual(initial.globalTables, []);
    assert.deepEqual(initial.global, globalTables.map(() => []));
    assert.equal((await getQueryProjectionStatus(root)).fresh, false);
    assert.equal((await getQueryProjectionStatus(root)).builtAt, null);
    await assertWearablesFresh(root);
    await forceFullReference(root);
    for (const [index, filters] of filterCases.entries()) {
      const expected = storedOracle(root, filters);
      assert.deepEqual(cold[index], expected, JSON.stringify(filters));
      assert.deepEqual(await summarizeWearableSourceHealthRuntime(root, filters), expected);
    }
    for (const revision of [2, 3]) {
      await withCanonicalWriteLock(root, () => appendFile(shard, JSON.stringify({
        ...(events[0] ?? observation("evt_new_source", "garmin", "2026-05-05", "steps", 9000, "count")),
        value: 9500, recordedAt: `2026-05-0${5 + revision}T09:00:00Z`,
        lifecycle: { revision: empty ? revision - 1 : revision, ...(revision === 3 ? { state: "deleted" } : {}) },
      }) + "\n"));
      const before = inspectProjection(root);
      assert.equal((await getQueryProjectionStatus(root)).fresh, false);
      const afterWrite = await Promise.all(filterCases.map(filters => summarizeWearableSourceHealthRuntime(root, filters)));
      const after = inspectProjection(root);
      assert.deepEqual(after.global, before.global);
      assert.deepEqual(after.globalMeta, before.globalMeta);
      assert.notEqual(after.wearableMeta, before.wearableMeta);
      assert.equal((await getQueryProjectionStatus(root)).fresh, false);
      await assertWearablesFresh(root);
      await forceFullReference(root);
      for (const [index, filters] of filterCases.entries()) {
        assert.deepEqual(afterWrite[index], storedOracle(root, filters), `revision ${revision}: ${JSON.stringify(filters)}`);
      }
    }
  });
}

test("source-only reads publish wearables once per manifest and never invoke global work", async () => {
  const { root, shard } = await fixture();
  const forbidden = [
    vi.spyOn(metrics, "buildMetricProjection"),
    vi.spyOn(search, "materializeSearchDocuments"),
    vi.spyOn(search, "materializeSampleSummarySearchDocuments"),
    vi.spyOn(metricStore, "insertMetricPoints"),
    vi.spyOn(metricStore, "extractMetricTargetsFromCanonicalEntities"),
    vi.spyOn(entityStore, "insertQueryEntities"),
    vi.spyOn(searchStore, "insertSearchDocuments"),
  ];
  const projected = vi.spyOn(projector, "buildWearableSummaryProjectionFromDataset");
  const inserted = vi.spyOn(wearableStore, "insertWearableSummaryRows");
  const encoded = vi.spyOn(codec, "stringifyStoredWearableProjectionSummary");
  const strict = vi.spyOn(source, "readVaultSourceStrict");
  const manifest = vi.spyOn(source, "listLockedProjectionSources");
  const publicProjection = vi.spyOn(publicJson, "projectPublicWearableSummaryBundle");
  // Even a first request for an absent provider must publish the complete
  // wearable portion, not a filtered subset falsely certified for everyone.
  assert.deepEqual(await summarizeWearableSourceHealthRuntime(root, { providers: ["missing"] }), []);
  assert.equal(manifest.mock.calls.length, 1, "one manifest accompanies one canonical snapshot");
  const first = await summarizeWearableSourceHealthRuntime(root);
  assert.ok(first.length > 0);
  for (let generation = 1; generation <= 4; generation += 1) {
    const encodingCalls = encoded.mock.calls.length;
    const before = inspectProjection(root);
    assert.ok(encodingCalls > 0);
    publicProjection.mockClear();
    for (let repeat = 0; repeat < 3; repeat += 1) {
      assert.deepEqual(await summarizeWearableSourceHealthRuntime(root), first);
    }
    assert.deepEqual(inspectProjection(root), before, "reuse must not republish rows or metadata");
    assert.equal(projected.mock.calls.length, generation);
    assert.equal(inserted.mock.calls.length, generation);
    assert.equal(strict.mock.calls.length, generation);
    assert.equal(encoded.mock.calls.length, encodingCalls);
    assert.ok(publicProjection.mock.calls.length > 0);
    for (const [bundle] of publicProjection.mock.calls) {
      assert.deepEqual([bundle.activityDays, bundle.bodyStateDays, bundle.recoveryDays, bundle.sleepNights], [[], [], [], []]);
    }
    if (generation < 4) {
      await withCanonicalWriteLock(root, () => appendFile(shard, JSON.stringify({
        schemaVersion: "murph.event.v1", id: `evt_unrelated_${generation}`, kind: "note", source: "manual",
        title: "Synthetic unrelated note", occurredAt: "2026-05-05T12:00:00Z", recordedAt: "2026-05-05T12:00:00Z",
      }) + "\n"));
      assert.deepEqual(await summarizeWearableSourceHealthRuntime(root), first);
    }
  }
  for (const spy of forbidden) assert.equal(spy.mock.calls.length, 0);
  assert.deepEqual(inspectProjection(root).global, globalTables.map(() => []));
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
});

for (const order of ["source-global", "global-source"] as const) {
  test(`${order} derives and encodes provider rows once, including after canonical writes`, async () => {
    const { root, shard } = await fixture();
    const projected = vi.spyOn(projector, "buildWearableSummaryProjectionFromDataset");
    const inserted = vi.spyOn(wearableStore, "insertWearableSummaryRows");
    const metricProjection = vi.spyOn(metrics, "buildMetricProjection");
    const encoded = vi.spyOn(codec, "stringifyStoredWearableProjectionSummary");
    for (let generation = 1; generation <= 3; generation += 1) {
      if (generation > 1) {
        await withCanonicalWriteLock(root, () => appendFile(shard, JSON.stringify(generation === 2
          ? { schemaVersion: "murph.event.v1", id: "evt_unrelated", kind: "note", source: "manual", title: "Synthetic note", occurredAt: "2026-05-05T12:00:00Z", recordedAt: "2026-05-05T12:00:00Z" }
          : observation("evt_later_sleep", "oura", "2026-05-08", "totalSleepMinutes", 510, "minutes")) + "\n"));
      }
      if (order === "source-global") {
        await summarizeWearableSourceHealthRuntime(root);
        const before = inspectProjection(root);
        const encodingCalls = encoded.mock.calls.length;
        assert.equal((await getQueryProjectionStatus(root)).fresh, false);
        await publishAllStaleSections(root);
        assert.deepEqual(inspectProjection(root).wearable, before.wearable);
        assert.equal(inspectProjection(root).wearableMeta, before.wearableMeta);
        assert.equal(encoded.mock.calls.length, encodingCalls);
      } else {
        await publishAllStaleSections(root);
        const before = inspectProjection(root);
        await summarizeWearableSourceHealthRuntime(root);
        assert.deepEqual(inspectProjection(root), before);
      }
      assert.equal((await getQueryProjectionStatus(root)).fresh, true);
      assert.equal(projected.mock.calls.length, generation);
      assert.equal(inserted.mock.calls.length, generation);
      assert.equal(metricProjection.mock.calls.length, generation);
      assert.deepEqual(await summarizeWearableSourceHealthRuntime(root), storedOracle(root, {}));
    }
  });
}

test("malformed canonical input preserves the strict error and never serves stale rows", async () => {
  const { root, shard } = await fixture();
  await rebuildQueryProjection(root);
  const databasePath = queryProjectionSectionPath(currentQueryProjectionLocation(root), "wearables");
  const before = await readFile(databasePath);
  await withCanonicalWriteLock(root, () => appendFile(shard, "{malformed canonical record\n"));
  const expected = await readVaultSourceStrict(root).then(() => null, (error: unknown) => error);
  assert.ok(expected instanceof Error);
  for (const filters of [{}, { providers: [] }, { providers: ["missing"] }]) {
    await assert.rejects(summarizeWearableSourceHealthRuntime(root, filters), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.constructor, expected.constructor);
      assert.equal(error.message, expected.message);
      return true;
    });
  }
  assert.deepEqual(await readFile(databasePath), before);
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
});

test("derivation and publication retain the canonical lock through exact row capture", async () => {
  const { root } = await fixture();
  const originalProject = projector.buildWearableSummaryProjectionFromDataset;
  vi.spyOn(projector, "buildWearableSummaryProjectionFromDataset").mockImplementation((...args: Parameters<typeof originalProject>) => {
    assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), true);
    return originalProject(...args);
  });
  const originalInsert = wearableStore.insertWearableSummaryRows;
  const insert = vi.spyOn(wearableStore, "insertWearableSummaryRows").mockImplementation((...args: Parameters<typeof originalInsert>) => {
    assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), true);
    return originalInsert(...args);
  });
  const originalRead = wearableStore.readWearableSummaryRows;
  const read = vi.spyOn(wearableStore, "readWearableSummaryRows").mockImplementation((...args: Parameters<typeof originalRead>) => {
    assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), true);
    return originalRead(...args);
  });
  await Promise.all(Array.from({ length: 4 }, () => summarizeWearableSourceHealthRuntime(root)));
  assert.equal(insert.mock.calls.length, 1);
  assert.equal(read.mock.calls.length, 4);
});

for (const state of ["legacy", "future", "unreadable", "missing-metadata", "corrupt-metadata"] as const) {
  test(`source health repairs ${state} derived state without certifying stale global work`, async () => {
    const { root, shard } = await fixture();
    await rebuildQueryProjection(root);
    const expected = storedOracle(root, {});
    const before = inspectProjection(root);
    const canonicalBefore = await readFile(shard);
    const databasePath = queryProjectionSectionPath(currentQueryProjectionLocation(root), "wearables");
    if (state === "legacy" || state === "future") {
      executeSql(root, `PRAGMA user_version = ${QUERY_PROJECTION_SQLITE_VERSION + (state === "legacy" ? -1 : 1)}`);
    } else if (state === "unreadable") {
      await writeFile(databasePath, "synthetic unreadable index");
    } else if (state === "missing-metadata") {
      executeSql(root, "DELETE FROM query_meta WHERE key = 'source_manifest'");
    } else {
      executeSql(root, "UPDATE query_meta SET value = '{bad manifest' WHERE key = 'source_manifest'");
    }
    assert.equal((await getQueryProjectionStatus(root)).fresh, false);
    const projected = vi.spyOn(projector, "buildWearableSummaryProjectionFromDataset");
    assert.deepEqual(await summarizeWearableSourceHealthRuntime(root), expected);
    assert.equal(projected.mock.calls.length, 1);
    await assertWearablesFresh(root);
    assert.deepEqual(inspectProjection(root).global, before.global);
    assert.deepEqual(inspectProjection(root).globalMeta, before.globalMeta);
    assert.equal((await getQueryProjectionStatus(root)).fresh, true);
    await publishAllStaleSections(root);
    assert.equal((await getQueryProjectionStatus(root)).fresh, true);
    assert.equal(projected.mock.calls.length, 1, "global repair reuses the new wearable generation");
    assert.deepEqual(await readFile(shard), canonicalBefore);
  });
}

test("a matching empty manifest and a reused builtAt cannot certify unpublished or stale global sections", async () => {
  const { root, shard } = await fixture(true);
  await rm(path.join(root, "vault.json"));
  await rm(shard);
  assert.deepEqual(await source.listCanonicalSourceManifest(root), []);
  assert.deepEqual(await summarizeWearableSourceHealthRuntime(root), []);
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
  await publishAllStaleSections(root);
  assert.equal((await getQueryProjectionStatus(root)).fresh, true);
  executeSql(root, "UPDATE query_meta SET value = '2026-01-01T00:00:00.000Z' WHERE key = 'built_at'", "entities");
  await withCanonicalWriteLock(root, () => writeFile(shard, JSON.stringify(
    observation("evt_first", "garmin", "2026-05-01", "steps", 8000, "count"),
  ) + "\n"));
  const before = inspectProjection(root);
  await summarizeWearableSourceHealthRuntime(root);
  assert.deepEqual(inspectProjection(root).globalMeta, before.globalMeta);
  assert.notEqual(inspectProjection(root).wearableMeta, before.wearableMeta);
  assert.equal((await getQueryProjectionStatus(root)).builtAt, "2026-01-01T00:00:00.000Z");
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
});

test("failed wearable metadata publication keeps the previous file byte-identical and remains retryable", async () => {
  const { root, shard } = await fixture();
  await rebuildQueryProjection(root);
  await withCanonicalWriteLock(root, () => appendFile(shard, JSON.stringify(
    observation("evt_new_sleep", "oura", "2026-05-09", "totalSleepMinutes", 490, "minutes"),
  ) + "\n"));
  const before = inspectProjection(root);
  const file = queryProjectionSectionPath(currentQueryProjectionLocation(root), "wearables");
  const beforeBytes = await readFile(file);
  const insert = wearableStore.insertWearableSummaryRows;
  const fail = vi.spyOn(wearableStore, "insertWearableSummaryRows").mockImplementation((...args) => {
    insert(...args);
    args[0].exec(`CREATE TRIGGER fail_wearable_metadata BEFORE INSERT ON query_meta
      WHEN NEW.key = 'source_manifest' BEGIN
        SELECT RAISE(ABORT, 'injected wearable publication failure');
      END;`);
  });
  let report!: CliTiming;
  await assert.rejects(measuredQuery("wearables sources list", () => summarizeWearableSourceHealthRuntime(root), value => { report = value; }), /injected wearable publication failure/u);
  assertRebuildTiming(report, sourceRebuildPhases, root);
  assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), false);
  assert.deepEqual(inspectProjection(root), before);
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
  assert.deepEqual(await readFile(file), beforeBytes);
  fail.mockRestore();
  const actual = await summarizeWearableSourceHealthRuntime(root);
  await assertWearablesFresh(root);
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
  await forceFullReference(root);
  assert.deepEqual(actual, storedOracle(root, {}));
});

test("failed encoding leaves the existing projection unchanged and releases the lock", async () => {
  const { root, shard } = await fixture();
  await summarizeWearableSourceHealthRuntime(root);
  await withCanonicalWriteLock(root, () => appendFile(shard, JSON.stringify(
    observation("evt_new", "garmin", "2026-05-09", "steps", 9000, "count"),
  ) + "\n"));
  const before = inspectProjection(root);
  const failure = new Error("injected stored encoding failure");
  const encode = vi.spyOn(codec, "stringifyStoredWearableProjectionSummary").mockImplementation(() => { throw failure; });
  let report!: CliTiming;
  await assert.rejects(measuredQuery("wearables sources list", () => summarizeWearableSourceHealthRuntime(root), value => { report = value; }), error => error === failure);
  assertRebuildTiming(report, ["query-source-read", "query-wearable-dataset", "query-wearable-summary"], root);
  assert.deepEqual(inspectProjection(root), before);
  assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), false);
  encode.mockRestore();
  await summarizeWearableSourceHealthRuntime(root);
  await assertWearablesFresh(root);
});

test("failed global publication preserves the independently current wearable portion", async () => {
  const { root } = await fixture();
  const expected = await summarizeWearableSourceHealthRuntime(root);
  const before = inspectProjection(root);
  const projected = vi.spyOn(projector, "buildWearableSummaryProjectionFromDataset");
  const failure = new Error("injected global publication failure");
  const insert = vi.spyOn(searchStore, "insertSearchDocuments").mockImplementation(() => { throw failure; });
  let report!: CliTiming;
  await assert.rejects(measuredQuery("event list", () => publishAllStaleSections(root), value => { report = value; }), error => error === failure);
  assertRebuildTiming(report, rebuildPhases.filter(phase => phase !== "query-wearable-summary"), root);
  assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), false);
  assert.deepEqual(inspectProjection(root), before);
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
  assert.deepEqual(await summarizeWearableSourceHealthRuntime(root), expected);
  insert.mockRestore();
  await publishAllStaleSections(root);
  assert.equal((await getQueryProjectionStatus(root)).fresh, true);
  assert.equal(projected.mock.calls.length, 0);
});

test("corrupt stored activity evidence fails closed rather than falling back to raw health", async () => {
  const { root } = await fixture();
  await summarizeWearableSourceHealthRuntime(root);
  const database = new DatabaseSync(queryProjectionSectionPath(currentQueryProjectionLocation(root), "wearables"));
  try {
    database.prepare("UPDATE query_wearable_summaries SET summary_json = ? WHERE summary_kind = 'activity'")
      .run(createWearableSummaryEncoder(database)("{}"));
  } finally {
    database.close();
  }
  await assert.rejects(summarizeWearableSourceHealthRuntime(root), /activity evidence/iu);
});

// Exercise the public query APIs on the same synthetic canonical fixture used
// above, not a test-only reconstruction of the rebuild pipeline.
const rebuildPhases = [
  "query-source-read", "query-wearable-dataset", "query-metric-projection",
  "query-publication", "query-wearable-summary", "query-search-documents",
] as const;
const sourceRebuildPhases = [
  "query-source-read", "query-wearable-dataset", "query-wearable-summary", "query-publication",
] as const;
// Nested inside query-metric-projection, in completion order.
const metricSubphases = [
  "query-metric-samples", "query-metric-evidence", "query-metric-extract",
  "query-metric-precedence", "query-metric-targets",
] as const;

async function measuredQuery<T>(command: string, read: () => Promise<T>, publish?: (report: CliTiming) => void): Promise<T> {
  let result!: T;
  await withCliTiming(() => timeCliDispatch(command, async () => { result = await read(); }), publish);
  return result;
}

function assertRebuildTiming(report: CliTiming, expected: readonly CliTimingPhase[], root: string,
  expectedMetric: readonly CliTimingPhase[] = expected.includes("query-metric-projection") ? metricSubphases : []) {
  assert.deepEqual(normalizeCliTiming(report), report);
  assert.equal(report.droppedSpans, 0);
  assert.equal(report.droppedCalls, 0);
  assert.equal(report.commands.length, 1);
  const command = report.commands[0]!;
  assert.equal(command.calls, 1);
  assert.deepEqual(command.phases.filter(phase => rebuildPhases.some(name => name === phase.phase))
    .map(phase => phase.phase), expected);
  assert.deepEqual(command.phases.filter(phase => metricSubphases.some(name => name === phase.phase))
    .map(phase => phase.phase), expectedMetric);
  for (const phase of command.phases) {
    const measuredCpu = phase.phase === "query-metric-projection" || metricSubphases.some(name => name === phase.phase);
    assert.deepEqual(Object.keys(phase).sort(), measuredCpu
      ? ["buckets", "count", "cpu", "maxUs", "phase", "sumUs"]
      : ["buckets", "count", "maxUs", "phase", "sumUs"]);
    if (measuredCpu) {
      assert.ok(phase.cpu);
      assert.deepEqual(Object.keys(phase.cpu).sort(), ["count", "maxUs", "sumUs"]);
      assert.equal(phase.cpu.count, phase.count);
      for (const value of [phase.cpu.count, phase.cpu.sumUs, phase.cpu.maxUs]) {
        assert.ok(Number.isSafeInteger(value) && value >= 0);
      }
      assert.ok(phase.cpu.maxUs <= phase.cpu.sumUs);
    }
    for (const value of [phase.count, phase.sumUs, phase.maxUs, ...phase.buckets]) {
      assert.ok(Number.isSafeInteger(value) && value >= 0);
    }
    assert.equal(phase.buckets.length, 8);
    assert.equal(phase.buckets.reduce((sum, value) => sum + value, 0), phase.count);
    if (phase.phase === "query-publication") {
      // Each derived section has its own SQLite write span.
      const writes = expected.filter(name => ["query-metric-projection", "query-wearable-summary", "query-search-documents"].includes(name));
      assert.equal(phase.count, writes.length);
    } else if (expected.includes(phase.phase) || expectedMetric.includes(phase.phase)) assert.equal(phase.count, 1);
  }
  const serialized = JSON.stringify(report);
  for (const forbidden of [root, "evt_garmin_steps", "vault_01JNV40W8VFYQ2H7CMJY5A9R4K",
    "raw/private-fixture.json", "Synthetic private title", "Synthetic source health",
    "SYNTHETIC_QUERY_SENTINEL", "PRIVATE_TIMING_FAILURE", "providers", "entityCount", "searchDocumentCount"]) {
    assert.equal(serialized.includes(forbidden), false);
  }
}

async function removeProjection(root: string) {
  await Promise.all(QUERY_PROJECTION_SECTION_NAMES.map(section =>
    rm(queryProjectionSectionPath(currentQueryProjectionLocation(root), section), { force: true })));
}

test("full rebuild timing preserves canonical data, search output and freshness", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-17T00:00:00Z"));
  const { root, shard } = await fixture();
  const journal = path.join(root, "journal/2026/2026-05-01.md");
  await mkdir(path.dirname(journal), { recursive: true });
  await writeFile(journal, "---\ntitle: SYNTHETIC_QUERY_SENTINEL\n---\n\nSYNTHETIC_QUERY_SENTINEL\n");
  const canonical = await readFile(shard);
  const expected = await rebuildQueryProjection(root);
  const expectedSearch = await searchVaultRuntime(root, "SYNTHETIC_QUERY_SENTINEL");
  assert.ok(expectedSearch.total > 0);
  const expectedProjection = inspectProjection(root);
  await removeProjection(root);
  let report!: CliTiming;
  const actual = await measuredQuery("query projection rebuild", () => rebuildQueryProjection(root), value => { report = value; });
  assertRebuildTiming(report, rebuildPhases, root);
  assert.equal(report.commands[0]!.outcome, "ok");
  assert.deepEqual(actual, expected);
  assert.deepEqual(inspectProjection(root), expectedProjection);
  assert.deepEqual(await searchVaultRuntime(root, "SYNTHETIC_QUERY_SENTINEL"), expectedSearch);
  const before = await getQueryProjectionStatus(root);
  assert.equal(before.fresh, true);
  await measuredQuery("search query", () => searchVaultRuntime(root, "SYNTHETIC_QUERY_SENTINEL"), value => { report = value; });
  assertRebuildTiming(report, [], root);
  assert.deepEqual(await getQueryProjectionStatus(root), before);
  assert.deepEqual(await readFile(shard), canonical);
});

test("wearable-only timing omits unrelated work and a later non-forced publication reuses summaries", async () => {
  const { root, shard } = await fixture();
  const canonical = await readFile(shard);
  const expected = await summarizeWearableSourceHealthRuntime(root);
  const expectedProjection = inspectProjection(root);
  await removeProjection(root);
  let report!: CliTiming;
  const actual = await measuredQuery("wearables sources list", () => summarizeWearableSourceHealthRuntime(root), value => { report = value; });
  assertRebuildTiming(report, sourceRebuildPhases, root);
  assert.deepEqual(actual, expected);
  assert.deepEqual(inspectProjection(root), expectedProjection);
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
  assert.deepEqual(inspectProjection(root).globalTables, []);
  await assertWearablesFresh(root);
  assert.deepEqual(await measuredQuery("wearables sources list", () => summarizeWearableSourceHealthRuntime(root), value => { report = value; }), expected);
  assertRebuildTiming(report, [], root);
  await measuredQuery("query projection rebuild", () => publishAllStaleSections(root), value => { report = value; });
  assertRebuildTiming(report, rebuildPhases.filter(phase => phase !== "query-wearable-summary"), root);
  assert.equal((await getQueryProjectionStatus(root)).fresh, true);
  assert.deepEqual(inspectProjection(root).wearable, expectedProjection.wearable);
  assert.deepEqual(await readFile(shard), canonical);
});

test("rebuild phase boundaries measure actual owners including publication open, inserts and close", async () => {
  const { root } = await fixture();
  let tick = 0n;
  vi.spyOn(process.hrtime, "bigint").mockImplementation(() => tick);
  const advance = (us: number) => { tick += BigInt(us) * 1_000n; };
  const read = source.readVaultSourceStrict;
  vi.spyOn(source, "readVaultSourceStrict").mockImplementation(async (...args) => { advance(11); return read(...args); });
  const dataset = candidates.collectWearableDataset;
  vi.spyOn(candidates, "collectWearableDataset").mockImplementation((...args) => { advance(13); return dataset(...args); });
  const project = metrics.buildMetricProjection;
  vi.spyOn(metrics, "buildMetricProjection").mockImplementation((...args) => { advance(17); return project(...args); });
  const summarize = sampleSummaries.summarizeDailySamples;
  vi.spyOn(sampleSummaries, "summarizeDailySamples").mockImplementation((...args) => { advance(3); return summarize(...args); });
  const extract = metricPoints.extractMetricPoints;
  vi.spyOn(metricPoints, "extractMetricPoints").mockImplementation((...args) => { advance(7); return extract(...args); });
  const targets = metricStore.extractMetricTargetsFromCanonicalEntities;
  vi.spyOn(metricStore, "extractMetricTargetsFromCanonicalEntities").mockImplementation((...args) => { advance(19); return targets(...args); });
  const summary = projector.buildWearableSummaryProjectionFromDataset;
  vi.spyOn(projector, "buildWearableSummaryProjectionFromDataset").mockImplementation((...args) => { advance(23); return summary(...args); });
  const documents = search.materializeSearchDocuments;
  vi.spyOn(search, "materializeSearchDocuments").mockImplementation((...args) => { advance(29); return documents(...args); });
  const summaries = search.materializeSampleSummarySearchDocuments;
  vi.spyOn(search, "materializeSampleSummarySearchDocuments").mockImplementation((...args) => { advance(31); return summaries(...args); });
  const open = runtimeState.openSqliteRuntimeDatabase;
  vi.spyOn(runtimeState, "openSqliteRuntimeDatabase").mockImplementation((file, options) => {
    if (file.endsWith(".tmp")) advance(37);
    const database = open(file, options);
    if (file.endsWith(".tmp")) {
      const close = database.close.bind(database);
      vi.spyOn(database, "close").mockImplementation(() => { advance(43); close(); });
    }
    return database;
  });
  const insert = entityStore.insertQueryEntities;
  vi.spyOn(entityStore, "insertQueryEntities").mockImplementation((...args) => { advance(41); return insert(...args); });
  let report!: CliTiming;
  await measuredQuery("query projection rebuild", () => rebuildQueryProjection(root), value => { report = value; });
  assertRebuildTiming(report, rebuildPhases, root);
  assert.deepEqual(Object.fromEntries(report.commands[0]!.phases.filter(phase =>
    rebuildPhases.some(name => name === phase.phase)).map(phase => [phase.phase, phase.sumUs])), {
    "query-source-read": 11, "query-wearable-dataset": 13, "query-metric-projection": 46,
    "query-wearable-summary": 23, "query-search-documents": 60, "query-publication": 281,
  });
  // Nested, not additive: the parent also includes its own unspanned work (17).
  assert.deepEqual(Object.fromEntries(report.commands[0]!.phases.filter(phase =>
    metricSubphases.some(name => name === phase.phase)).map(phase => [phase.phase, phase.sumUs])), {
    "query-metric-samples": 3, "query-metric-evidence": 0, "query-metric-extract": 7,
    "query-metric-precedence": 0, "query-metric-targets": 19,
  });
});

test("metric subphase failure finishes open spans, keeps the original error and publishes nothing", async () => {
  const { root } = await fixture();
  const failure = new Error("PRIVATE_TIMING_FAILURE");
  const extract = vi.spyOn(metricPoints, "extractMetricPoints").mockImplementation(() => { throw failure; });
  let report!: CliTiming;
  await assert.rejects(measuredQuery("query projection rebuild", () => rebuildQueryProjection(root),
    value => { report = value; }), error => error === failure);
  assertRebuildTiming(report, ["query-source-read", "query-wearable-dataset", "query-metric-projection"], root,
    ["query-metric-samples", "query-metric-evidence", "query-metric-extract"]);
  assert.equal(report.commands[0]!.outcome, "error");
  assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), false);
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
  extract.mockRestore();
  await rebuildQueryProjection(root);
  assert.equal((await getQueryProjectionStatus(root)).fresh, true);
});

for (const mode of ["full", "wearable-only"] as const) {
  for (const boundary of ["source", "open", "close"] as const) {
    test(`${mode} ${boundary} failure closes timing scopes and releases the canonical lock`, async () => {
      const { root } = await fixture();
      const failure = new Error("PRIVATE_TIMING_FAILURE");
      if (boundary === "source") vi.spyOn(source, "readVaultSourceStrict").mockRejectedValue(failure);
      else {
        const open = runtimeState.openSqliteRuntimeDatabase;
        vi.spyOn(runtimeState, "openSqliteRuntimeDatabase").mockImplementation((file, options) => {
          if (file.endsWith(".tmp") && boundary === "open") throw failure;
          const database = open(file, options);
          if (file.endsWith(".tmp") && boundary === "close") {
            const close = database.close.bind(database);
            vi.spyOn(database, "close").mockImplementation(() => { close(); throw failure; });
          }
          return database;
        });
      }
      const run = (): Promise<unknown> => mode === "full"
        ? rebuildQueryProjection(root) : summarizeWearableSourceHealthRuntime(root);
      let report!: CliTiming;
      await assert.rejects(measuredQuery(mode === "full" ? "query projection rebuild" : "wearables sources list",
        run, value => { report = value; }), error => error === failure);
      assertRebuildTiming(report, boundary === "source" ? ["query-source-read"] :
        mode === "full" ? ["query-source-read", "query-wearable-dataset", "query-metric-projection", "query-publication"] : sourceRebuildPhases, root);
      assert.equal(report.commands[0]!.outcome, "error");
      assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), false);
      vi.restoreAllMocks();
      // A close failure prevents rename even after a successful build commit.
      assert.equal((await readFreshQueryProjectionSections(currentQueryProjectionLocation(root),
        await source.listCanonicalSourceManifest(root))).has("wearables"), false);
      assert.equal((await getQueryProjectionStatus(root)).fresh, false);
      await run();
      await assertWearablesFresh(root);
    });
  }
}

// Opt-in local measurement: no endpoint, provider, private vault or new harness.
// Rotated cold pairs exercise both public operations; timings are observations,
// not a flaky CI latency threshold or evidence of production speedup.
test.skipIf(process.env.MURPH_QUERY_REBUILD_PHASE_MEASURE !== "1")("synthetic rebuild phase measurement", async () => {
  const priorEndpoint = process.env.MURPH_CLI_TIMING_ENDPOINT;
  delete process.env.MURPH_CLI_TIMING_ENDPOINT;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-17T00:00:00Z"));
  try {
    const { root } = await fixture();
    for (const mode of ["full", "wearable-only"] as const) {
      const samples = { disabled: [] as number[], enabled: [] as number[] };
      const run = (): Promise<unknown> => mode === "full"
        ? rebuildQueryProjection(root) : summarizeWearableSourceHealthRuntime(root);
      let expected: unknown;
      let report!: CliTiming;
      let maxEnvelopeBytes = 0;
      for (let round = -1; round < 7; round += 1) {
        for (const enabled of round % 2 === 0 ? [false, true] : [true, false]) {
          await removeProjection(root);
          const started = process.hrtime.bigint();
          const result = await measuredQuery(mode === "full" ? "query projection rebuild" : "wearables sources list", run,
            enabled ? value => { report = value; } : undefined);
          const us = Number((process.hrtime.bigint() - started) / 1_000n);
          expected ??= result;
          assert.deepEqual(result, expected);
          if (round >= 0) samples[enabled ? "enabled" : "disabled"].push(us);
          if (enabled) {
            assertRebuildTiming(report, mode === "full" ? rebuildPhases : sourceRebuildPhases, root);
            maxEnvelopeBytes = Math.max(maxEnvelopeBytes, Buffer.byteLength(JSON.stringify({
              key: "a".repeat(32), startedUs: Number.MAX_SAFE_INTEGER, endedUs: Number.MAX_SAFE_INTEGER, timing: report,
            })));
          }
        }
      }
      const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
      assert.ok(maxEnvelopeBytes <= 8_192);
      console.log(JSON.stringify({ measurement: "synthetic-query-rebuild-phases", mode, pairs: 7,
        disabledSamplesUs: samples.disabled, enabledSamplesUs: samples.enabled,
        pairedDeltasUs: samples.enabled.map((us, index) => us - samples.disabled[index]!),
        disabledMedianUs: median(samples.disabled), enabledMedianUs: median(samples.enabled),
        observedDeltaUs: median(samples.enabled) - median(samples.disabled), maxEnvelopeBytes,
        phases: report.commands[0]!.phases,
        method: "Warm process, rotated cold-projection pairs, in-memory sink; bounded spans/bytes, no transport or production speedup claim." }));
    }
  } finally {
    if (priorEndpoint === undefined) delete process.env.MURPH_CLI_TIMING_ENDPOINT;
    else process.env.MURPH_CLI_TIMING_ENDPOINT = priorEndpoint;
  }
});

// The old ordinary-read path composed these same stored rows after global
// freshness. Keep that oracle independent of the new focused helper.
interface OrdinaryWearableReader {
  name: string;
  read: (root: string, filters: wearables.WearableMetricSummaryFilters) => Promise<unknown>;
  select: (bundle: wearables.ProjectedWearableSummaryBundle, filters: wearables.WearableMetricSummaryFilters) => unknown;
}
const ordinaryWearableReaders: OrdinaryWearableReader[] = [
  { name: "day", read: (root, filters) => ordinaryRuntime.summarizeWearableDayRuntime(root, filters.date ?? "2026-05-01", { providers: filters.providers }),
    select: (bundle, filters) => wearables.summarizeWearableDayFromBundle(bundle, filters.date ?? "2026-05-01") },
  { name: "latest", read: ordinaryRuntime.summarizeWearableLatestRuntime, select: wearables.summarizeWearableLatestFromBundle },
  { name: "metric-latest", read: (root, filters) => ordinaryRuntime.summarizeWearableMetricLatestRuntime(root, "steps", filters),
    select: (bundle, filters) => wearables.summarizeWearableMetricLatestFromBundle(bundle, "steps", filters) },
  { name: "metric-trend", read: (root, filters) => ordinaryRuntime.summarizeWearableMetricTrendRuntime(root, "hrv", filters),
    select: (bundle, filters) => wearables.summarizeWearableMetricTrendFromBundle(bundle, "hrv", filters) },
  { name: "drift", read: ordinaryRuntime.explainWearableDriftRuntime, select: wearables.explainWearableDriftFromBundle },
  { name: "activity", read: ordinaryRuntime.summarizeWearableActivityRuntime, select: wearables.summarizeWearableActivityFromBundle },
  { name: "body", read: ordinaryRuntime.summarizeWearableBodyStateRuntime, select: wearables.summarizeWearableBodyStateFromBundle },
  { name: "recovery", read: ordinaryRuntime.summarizeWearableRecoveryRuntime, select: wearables.summarizeWearableRecoveryFromBundle },
];
function ordinaryStoredOracle(reader: OrdinaryWearableReader, root: string, filters: wearables.WearableMetricSummaryFilters) {
  const compositionFilters = reader.name === "day"
    ? { date: filters.date ?? "2026-05-01", providers: filters.providers } : filters;
  const rows = wearableStore.readWearableSummaryRows(currentQueryProjectionLocation(root), { providers: filters.providers });
  return reader.select(composePublicWearableSummaryBundleFromStoredRows(rows, compositionFilters), filters);
}

for (const reader of ordinaryWearableReaders) {
  for (const empty of [false, true]) {
    test(`${reader.name}: focused cold/repeated/fresh/global/correction/deletion equals independent full rows (empty=${empty})`, async () => {
      const { root, shard, events } = await fixture(empty);
      const cases: wearables.WearableMetricSummaryFilters[] = [...filterCases,
        { providers: ["garmin", "oura"] }, { from: "2026-05-01", to: "2026-05-04", windowDays: 3 }];
      let report!: CliTiming;
      const read = (filters: wearables.WearableMetricSummaryFilters) => measuredQuery(
        `wearables ${reader.name}`, () => reader.read(root, filters), value => { report = value; });
      const cold = [];
      for (const [index, filters] of cases.entries()) {
        cold.push(await read(filters));
        assertRebuildTiming(report, index === 0 ? sourceRebuildPhases : [], root);
      }
      assert.deepEqual(inspectProjection(root).globalTables, []);
      assert.equal((await getQueryProjectionStatus(root)).fresh, false);
      await assertWearablesFresh(root);
      // A real global operation must still do its work, without re-encoding
      // the focused generation. Then force an independent full-row oracle.
      await measuredQuery("query list", () => publishAllStaleSections(root), value => { report = value; });
      assertRebuildTiming(report, rebuildPhases.filter(phase => phase !== "query-wearable-summary"), root);
      assert.equal((await getQueryProjectionStatus(root)).fresh, true);
      await forceFullReference(root);
      const full = inspectProjection(root);
      for (const [index, filters] of cases.entries()) {
        const expected = JSON.stringify(ordinaryStoredOracle(reader, root, filters));
        assert.equal(JSON.stringify(cold[index]), expected);
        assert.equal(JSON.stringify(await read(filters)), expected);
        assertRebuildTiming(report, [], root);
      }
      assert.deepEqual(inspectProjection(root), full);
      for (const revision of empty ? [] : [2, 3]) {
        await withCanonicalWriteLock(root, () => appendFile(shard, events.map(event => JSON.stringify({
          ...event, value: event.value + 10, recordedAt: "2026-05-05T12:00:00Z",
          lifecycle: { revision, ...(revision === 3 ? { state: "deleted" } : {}) },
        })).join("\n") + "\n"));
        const before = inspectProjection(root);
        const actual = [];
        for (const [index, filters] of cases.entries()) {
          actual.push(await read(filters));
          assertRebuildTiming(report, index === 0 ? sourceRebuildPhases : [], root);
        }
        assert.deepEqual(inspectProjection(root).global, before.global);
        assert.deepEqual(inspectProjection(root).globalMeta, before.globalMeta);
        assert.equal((await getQueryProjectionStatus(root)).fresh, false);
        await measuredQuery("query list", () => publishAllStaleSections(root), value => { report = value; });
        assertRebuildTiming(report, rebuildPhases.filter(phase => phase !== "query-wearable-summary"), root);
        await forceFullReference(root);
        for (const [index, filters] of cases.entries()) {
          assert.equal(JSON.stringify(actual[index]), JSON.stringify(ordinaryStoredOracle(reader, root, filters)));
        }
      }
    });
  }

  test(`${reader.name}: focused capture holds the reentrant lock and failed publication rolls back`, async () => {
    const { root, shard, events } = await fixture();
    await summarizeWearableSourceHealthRuntime(root);
    const capture = wearableStore.readWearableSummaryRows;
    const captured = vi.spyOn(wearableStore, "readWearableSummaryRows").mockImplementation((...args) => {
      assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), true);
      return capture(...args);
    });
    await withCanonicalWriteLock(root, () => reader.read(root, {}));
    assert.equal(captured.mock.calls.length, 1);
    await withCanonicalWriteLock(root, () => appendFile(shard, JSON.stringify({ ...events[0],
      value: 9900, recordedAt: "2026-05-05T12:00:00Z", lifecycle: { revision: 2 },
    }) + "\n"));
    const before = inspectProjection(root);
    const insert = wearableStore.insertWearableSummaryRows;
    const failing = vi.spyOn(wearableStore, "insertWearableSummaryRows").mockImplementation((...args) => {
      insert(...args);
      throw new Error("synthetic wearable publication failure");
    });
    await assert.rejects(reader.read(root, {}), /synthetic wearable publication failure/u);
    assert.deepEqual(inspectProjection(root), before);
    assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), false);
    failing.mockRestore();
    await reader.read(root, {});
    await assertWearablesFresh(root);
    assert.equal((await getQueryProjectionStatus(root)).fresh, false);
  });
}

test("all eight ordinary readers reject malformed canonical input even for empty provider scopes", async () => {
  const { root, shard } = await fixture();
  await rebuildQueryProjection(root);
  const dbPath = queryProjectionSectionPath(currentQueryProjectionLocation(root), "wearables");
  const before = await readFile(dbPath);
  await withCanonicalWriteLock(root, () => appendFile(shard, "{malformed synthetic source\n"));
  const expected = await readVaultSourceStrict(root).then(() => null, (error: unknown) => error);
  assert.ok(expected instanceof Error);
  for (const reader of ordinaryWearableReaders) {
    for (const filters of [{}, { providers: [] }, { providers: ["missing"] }]) {
      await assert.rejects(reader.read(root, filters), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.constructor, expected.constructor);
        assert.equal(error.message, expected.message);
        return true;
      });
    }
  }
  assert.deepEqual(await readFile(dbPath), before);
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
});


function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
function phaseCount(report: CliTiming, phase: CliTimingPhase) {
  return report.commands.flatMap(command => command.phases).filter(row => row.phase === phase)
    .reduce((sum, row) => sum + row.count, 0);
}

test("wearable-only readers finish before an unrelated parked writer, without acquiring its lock", async () => {
  const { root } = await fixture();
  await summarizeWearableSourceHealthRuntime(root);
  const cases = ordinaryWearableReaders.flatMap(reader => [{}, { providers: [] }].map(filters => ({
    reader, filters, expected: JSON.stringify(ordinaryStoredOracle(reader, root, filters)),
  })));
  const held = gate(); const release = gate(); const attempted = gate();
  const owner = withCanonicalWriteLock(root, async () => { held.release(); await release.promise; });
  await held.promise;
  const lock = core.withCanonicalWriteLock;
  const acquired = vi.spyOn(core, "withCanonicalWriteLock").mockImplementation((...args: Parameters<typeof lock>) => {
    attempted.release(); return lock(...args);
  });
  const pending: Promise<unknown>[] = [];
  try {
    for (const { reader, filters, expected } of cases) {
      let report!: CliTiming;
      const read = measuredQuery(`wearables ${reader.name}`, () => reader.read(root, filters), value => { report = value; });
      pending.push(read);
      assert.equal(await Promise.race([read.then(() => "read"), attempted.promise.then(() => "locked")]), "read");
      assert.equal(JSON.stringify(await read), expected);
      assertRebuildTiming(report, [], root);
      for (const phase of ["query-freshness", "query-manifest", "query-status"] as const) assert.equal(phaseCount(report, phase), 1);
      assert.equal(phaseCount(report, "query-wait"), 0);
    }
    assert.equal(acquired.mock.calls.length, 0);
    assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), true);
  } finally { release.release(); await owner; await Promise.allSettled(pending); }
});

for (const read of [
  ordinaryRuntime.summarizeWearableSleepRuntime,
  summarizeWearableSourceHealthRuntime,
  (root: string) => ordinaryRuntime.listMetricPointsByPublicSourceRuntime(root, { providers: ["garmin"], metricKeys: ["steps"] }),
]) {
  test(`${read.name} captures certified wearable rows before a parked writer releases its lock`, async () => {
    const { root } = await fixture();
    const expected = await read(root);
    const held = gate(); const release = gate(); const attempted = gate();
    const owner = withCanonicalWriteLock(root, async () => { held.release(); await release.promise; });
    await held.promise;
    const lock = core.withCanonicalWriteLock;
    vi.spyOn(core, "withCanonicalWriteLock").mockImplementation((...args: Parameters<typeof lock>) => {
      attempted.release(); return lock(...args);
    });
    const globalStatus = vi.spyOn(freshness, "readProjectionStatus");
    const capture = vi.spyOn(wearableStore, "readWearableSummaryRows");
    const pending = read(root);
    try {
      assert.equal(await Promise.race([pending.then(() => "read"), attempted.promise.then(() => "locked")]), "read");
      assert.equal(capture.mock.calls.length, 1);
      assert.equal(globalStatus.mock.calls.length, 0);
    } finally { release.release(); await owner; await pending.catch(() => undefined); }
    assert.deepEqual(await pending, expected);
  });
}

for (const state of ["missing", "wearable-only", "legacy", "future", "unreadable", "schema-id", "entity-certificate", "metric-certificate", "wearable-manifest"] as const) {
  test(`wearable preflight checks its own certificate with ${state} state`, async () => {
    const { root } = await fixture(); await rebuildQueryProjection(root);
    const reader = ordinaryWearableReaders[1]!;
    const expected = JSON.stringify(ordinaryStoredOracle(reader, root, {}));
    if (state === "missing" || state === "wearable-only") {
      await removeProjection(root);
      if (state === "wearable-only") await summarizeWearableSourceHealthRuntime(root);
    } else if (state === "legacy" || state === "future") {
      executeSql(root, `PRAGMA user_version = ${QUERY_PROJECTION_SQLITE_VERSION + (state === "legacy" ? -1 : 1)}`);
    } else if (state === "unreadable") await writeFile(queryProjectionSectionPath(currentQueryProjectionLocation(root), "wearables"), "synthetic invalid database");
    else if (state === "schema-id") executeSql(root, "UPDATE query_meta SET value = 'unsupported' WHERE key = 'schema_version'");
    else if (state === "entity-certificate") executeSql(root, "DELETE FROM query_meta WHERE key = 'source_manifest'", "entities");
    else if (state === "metric-certificate") executeSql(root, "UPDATE query_meta SET value = 'stale' WHERE key = 'source_manifest'", "metrics");
    else executeSql(root, "DELETE FROM query_meta WHERE key = 'source_manifest'");
    assert.equal((await getQueryProjectionStatus(root)).fresh, false);
    const wearableFresh = ["wearable-only", "entity-certificate", "metric-certificate"].includes(state);
    const captured = wearableStore.readWearableSummaryRows;
    vi.spyOn(wearableStore, "readWearableSummaryRows").mockImplementation((...args) => {
      assert.equal(existsSync(path.join(root, CANONICAL_WRITE_LOCK_DIRECTORY)), !wearableFresh); return captured(...args);
    });
    let report!: CliTiming;
    assert.equal(JSON.stringify(await measuredQuery("wearables latest", () => reader.read(root, {}), value => { report = value; })), expected);
    assert.equal(phaseCount(report, "query-freshness"), 1);
    assert.equal(phaseCount(report, "query-wait"), wearableFresh ? 0 : 1);
    assert.equal(phaseCount(report, "query-rebuild"), wearableFresh ? 0 : 1);
    assert.equal(phaseCount(report, "query-metric-projection") + phaseCount(report, "query-search-documents"), 0);
    await assertWearablesFresh(root);
    // Replacing wearables preserves the independently certified entity and metric files.
    assert.equal((await getQueryProjectionStatus(root)).fresh, !["missing", "wearable-only", "entity-certificate", "metric-certificate"].includes(state));
    await publishAllStaleSections(root);
    assert.equal((await getQueryProjectionStatus(root)).fresh, true);
  });
}

for (const outcome of ["commit", "rollback"] as const) {
  test(`wearable readers see only ${outcome} after a reentrant full rebuild inside the writer`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "wearable-global-write-")); roots.push(root);
    await core.initializeVault({ vaultRoot: root, timezone: "UTC", createdAt: "2026-05-01T00:00:00Z" });
    await rebuildQueryProjection(root);
    const held = gate(); const release = gate(); const attempted = gate();
    const failure = new Error("synthetic persistence rollback");
    const writer = core.withHostedCanonicalWritePort({ async persistCanonicalWrite() {
      // This is a real canonical mutation before durable persistence completes.
      // A wearable certificate here is not proof that the outer owner committed.
      assert.ok((await summarizeWearableSourceHealthRuntime(root)).length > 0);
      assert.equal((await rebuildQueryProjection(root)).fresh, true);
      held.release(); await release.promise;
      // Outside ordinary readers are now queued behind this owner. Its own
      // ordinary read must remain reentrant, not join any pending reader.
      await ordinaryRuntime.summarizeWearableLatestRuntime(root);
      if (outcome === "rollback") throw failure;
    } }, () => core.importDeviceBatch({ vaultRoot: root, provider: "garmin", importedAt: "2026-05-06T09:00:00Z", events: [{
      kind: "observation", title: "Synthetic concurrent steps", timeZone: "UTC",
      occurredAt: "2026-05-06T08:00:00Z", recordedAt: "2026-05-06T09:00:00Z",
      externalRef: { system: "garmin", resourceType: "daily", resourceId: "synthetic-concurrent" },
      fields: { metric: "steps", value: 9900, unit: "count" },
    }] })).then(() => null, (error: unknown) => error);
    await Promise.race([held.promise, writer.then(() => { throw new Error("Writer did not reach the persistence boundary"); })]);
    const tentative = inspectProjection(root);
    const readers = [
      ...ordinaryWearableReaders.map(reader => () => reader.read(root, {})),
      () => ordinaryRuntime.summarizeWearableSleepRuntime(root),
      () => ordinaryRuntime.summarizeWearableSleepPatternRuntime(root, { now: "2026-05-07T00:00:00Z" }),
      () => summarizeWearableSourceHealthRuntime(root),
      () => ordinaryRuntime.listMetricPointsByPublicSourceRuntime(root, { providers: ["garmin"], metricKeys: ["steps"] }),
    ];
    const lock = core.withCanonicalWriteLock; let attempts = 0;
    vi.spyOn(core, "withCanonicalWriteLock").mockImplementation((...args: Parameters<typeof lock>) => {
      if (++attempts === readers.length) attempted.release(); return lock(...args);
    });
    const captured = vi.spyOn(wearableStore, "readWearableSummaryRows");
    const unrelatedBuilders = [vi.spyOn(metrics, "buildMetricProjection"), vi.spyOn(search, "materializeSearchDocuments")];
    const wearableBuilder = vi.spyOn(projector, "buildWearableSummaryProjectionFromDataset");
    const pending = readers.map(read => read());
    const reads = Promise.all(pending);
    try {
      assert.match(String(tentative.wearableMeta), /^tentative:/u);
      assert.deepEqual([...readFreshQueryProjectionSections(currentQueryProjectionLocation(root),
        await source.listCanonicalSourceManifest(root))], []);
      assert.equal((await getQueryProjectionStatus(root)).fresh, false);
      assert.equal(await Promise.race([...pending.map(read => read.then(() => "read")), attempted.promise.then(() => "locked")]), "locked");
      assert.equal(captured.mock.calls.length, 0);
    } finally { release.release(); await writer; await reads.catch(() => undefined); }
    assert.equal(await writer, outcome === "rollback" ? failure : null);
    const actual = await reads;
    assert.equal(wearableBuilder.mock.calls.length, outcome === "commit" ? 0 : 1);
    for (const builder of unrelatedBuilders) assert.equal(builder.mock.calls.length, 0);
    assert.deepEqual(inspectProjection(root).global, tentative.global);
    assert.deepEqual(inspectProjection(root).globalMeta, tentative.globalMeta);
    await assertWearablesFresh(root);
    await forceFullReference(root);
    assert.deepEqual(actual, await Promise.all(readers.map(read => read())));
  });
}

test("a canonical write after the fresh status observation retains the old check/read boundary", async () => {
  const { root, shard, events } = await fixture(); await rebuildQueryProjection(root);
  const filters = { providers: ["garmin"] };
  const expected = JSON.stringify(ordinaryStoredOracle(ordinaryWearableReaders[0]!, root, filters));
  const manifest = source.listCanonicalSourceManifest;
  const check = vi.spyOn(source, "listCanonicalSourceManifest").mockImplementationOnce(async (...args) => {
    const observed = await manifest(...args);
    await withCanonicalWriteLock(root, () => appendFile(shard, JSON.stringify({ ...events[0], value: 9100,
      lifecycle: { revision: 2 }, recordedAt: "2026-05-06T09:00:00Z" }) + "\n"));
    return observed;
  });
  // The committed write occurs after the real fresh observation, before the
  // stored-row capture. The baseline did not retry this check/read window.
  const captured = vi.spyOn(wearableStore, "readWearableSummaryRows");
  const result = await ordinaryWearableReaders[0]!.read(root, filters);
  assert.equal(JSON.stringify(result), expected);
  assert.equal(check.mock.calls.length, 1); assert.equal(captured.mock.calls.length, 1);
  check.mockRestore();
  const current = await ordinaryRuntime.summarizeWearableDayRuntime(root, "2026-05-01", filters);
  assert.notEqual(JSON.stringify(current), expected);
  assert.equal((await getQueryProjectionStatus(root)).fresh, false);
});

for (const race of ["version-only", "missing-file", "missing-table", "corrupt-dictionary"] as const) {
  test(`wearable read pins its file through ${race} after manifest observation`, async () => {
    const { root } = await fixture();
    for (const filters of [{}, { providers: [] }]) {
      await removeProjection(root); await rebuildQueryProjection(root);
      const before = ordinaryStoredOracle(ordinaryWearableReaders[1]!, root, filters);
      const manifest = source.listCanonicalSourceManifest;
      vi.spyOn(source, "listCanonicalSourceManifest").mockImplementationOnce(async (...args) => {
        const observed = await manifest(...args);
        if (race === "version-only") executeSql(root, `PRAGMA user_version = ${QUERY_PROJECTION_SQLITE_VERSION - 1}`);
        if (race === "missing-file") await rm(queryProjectionSectionPath(currentQueryProjectionLocation(root), "wearables"));
        if (race === "missing-table") executeSql(root, "DROP TABLE query_wearable_summary_shapes");
        if (race === "corrupt-dictionary") executeSql(root, "UPDATE query_wearable_summary_shapes SET keys_json = '[1]'");
        return observed;
      });
      const reader = ordinaryWearableReaders[1]!;
      const actual = await reader.read(root, filters).then(value => ({ value }), (error: unknown) => ({ error }));
      if (race === "missing-file") {
        // Unlinking a published generation cannot invalidate its open reader.
        assert.deepEqual(actual, { value: before });
        vi.restoreAllMocks();
        continue;
      }
      const expected = await Promise.resolve().then(() => ordinaryStoredOracle(reader, root, filters))
        .then(value => ({ value }), (error: unknown) => ({ error }));
      assert.equal("error" in actual, filters.providers === undefined && race !== "version-only");
      if ("error" in expected) {
        assert.ok(expected.error instanceof Error); assert.ok("error" in actual && actual.error instanceof Error);
        assert.equal(actual.error.constructor, expected.error.constructor); assert.equal(actual.error.message, expected.error.message);
      } else {
        assert.ok("value" in actual); assert.deepEqual(actual.value, expected.value);
      }
      vi.restoreAllMocks();
    }
  });
}

test("fresh-global ordinary read captures dictionary and rows in one SQLite generation", async () => {
  const { root } = await fixture(); await rebuildQueryProjection(root);
  const location = currentQueryProjectionLocation(root); const filters = { providers: ["garmin"] };
  const rows = wearableStore.readWearableSummaryRows(location, filters);
  const before = ordinaryStoredOracle(ordinaryWearableReaders[0]!, root, filters);
  const next = { ...rows, rows: rows.rows.map(row => ({ ...row, summaryJson: JSON.stringify(Object.fromEntries(
    Object.entries(JSON.parse(row.summaryJson.replace(/8000/gu, "9100"))).reverse(),
  )) })) };
  const manifest = freshness.sectionCertificate(await source.listCanonicalSourceManifest(root), "wearables");
  const readShapes = shapeStore.readWearableSummaryShapes;
  vi.spyOn(shapeStore, "readWearableSummaryShapes").mockImplementationOnce(database => {
    const shapes = readShapes(database);
    schema.publishQueryProjectionSection(location, "wearables", manifest, writer => wearableStore.insertWearableSummaryRows(writer, next.rows));
    return shapes;
  });
  try {
    assert.deepEqual(await ordinaryRuntime.summarizeWearableDayRuntime(root, "2026-05-01", filters), before);
    const after = wearables.summarizeWearableDayFromBundle(composePublicWearableSummaryBundleFromStoredRows(next, { ...filters, date: "2026-05-01" }), "2026-05-01");
    assert.notDeepEqual(after, before);
    assert.deepEqual(await ordinaryRuntime.summarizeWearableDayRuntime(root, "2026-05-01", filters), after);
  } finally { vi.restoreAllMocks(); }
});

test("wearable-only and full generations both charge one unlocked check", async () => {
  const { root } = await fixture(); await summarizeWearableSourceHealthRuntime(root);
  let tick = 0n; vi.spyOn(process.hrtime, "bigint").mockImplementation(() => tick);
  const manifest = source.listCanonicalSourceManifest;
  vi.spyOn(source, "listCanonicalSourceManifest").mockImplementation(async (...args) => { tick += 11_000n; return manifest(...args); });
  const publicStatus = vi.spyOn(freshness, "readProjectionStatus");
  const wearableStatus = freshness.openCertifiedSection;
  vi.spyOn(freshness, "openCertifiedSection").mockImplementation((...args) => { tick += 17_000n; return wearableStatus(...args); });
  let report!: CliTiming;
  const read = () => measuredQuery("wearables latest", () => ordinaryRuntime.summarizeWearableLatestRuntime(root), value => { report = value; });
  await read(); assertRebuildTiming(report, [], root);
  assert.equal(publicStatus.mock.calls.length, 0);
  const phase = (name: CliTimingPhase) => report.commands[0]!.phases.find(row => row.phase === name)!;
  assert.equal(phase("query-freshness").count, 1); assert.equal(phase("query-freshness").sumUs, 28);
  assert.equal(phase("query-manifest").sumUs, 11); assert.equal(phase("query-status").sumUs, 17);
  await rebuildQueryProjection(root);
  await read(); assertRebuildTiming(report, [], root);
  assert.equal(phase("query-freshness").count, 1); assert.equal(phase("query-freshness").sumUs, 28);
  assert.equal(phaseCount(report, "query-wait"), 0);
  const failure = new Error("synthetic preflight failure");
  vi.spyOn(source, "listCanonicalSourceManifest").mockRejectedValueOnce(failure);
  await assert.rejects(read(), error => error === failure);
  assert.equal(report.commands[0]!.outcome, "error");
  assert.equal(phaseCount(report, "query-freshness"), 1);
});

test("legacy confidence prose is ignored without rebuilding and disappears on wearable publication", async () => {
  const { root, shard } = await fixture();
  await rebuildQueryProjection(root);
  const location = currentQueryProjectionLocation(root);
  const rows = wearableStore.readWearableSummaryRows(location, {}).rows;
  const expected = composePublicWearableSummaryBundleFromStoredRows({
    rows, providers: [], providerFilterWasProvided: false,
  }, {});
  const database = new DatabaseSync(queryProjectionSectionPath(location, "wearables"));
  try {
    const encode = createWearableSummaryEncoder(database);
    const update = database.prepare("UPDATE query_wearable_summaries SET summary_json = ? WHERE id = ?");
    for (const [index, row] of rows.entries()) {
      if (row.summaryKind === "source_health") continue;
      // Alternate old compact and old full envelopes, both under today's schema.
      const summary = index % 2 === 0
        ? JSON.parse(row.summaryJson)
        : codec.parseStoredWearableSummary<Record<string, unknown>>(row.summaryKind, row.summaryJson)!;
      if (row.summaryKind === "activity") {
        summary.activityEvidence = JSON.parse(row.summaryJson).activityEvidence;
      }
      for (const value of Object.values(summary)) {
        if (value && typeof value === "object" && "confidence" in value) {
          Object.assign(value.confidence!, { reasons: ["Synthetic obsolete confidence explanation."] });
        }
      }
      update.run(encode(JSON.stringify(summary)), row.id);
    }
  } finally { database.close(); }
  const before = inspectProjection(root);
  const unrelatedBuilders = [vi.spyOn(metrics, "buildMetricProjection"), vi.spyOn(search, "materializeSearchDocuments")];
  const publishSpy = vi.spyOn(projector, "buildWearableSummaryProjectionFromDataset");
  const actual = await rebuild.readFreshWearableSummaryRows(root, {});
  assert.deepEqual(composePublicWearableSummaryBundleFromStoredRows(actual, {}), expected);
  assert.doesNotMatch(JSON.stringify(expected), /"reasons"/u);
  assert.equal((await getQueryProjectionStatus(root)).fresh, true);
  assert.deepEqual(inspectProjection(root), before);
  assert.equal(publishSpy.mock.calls.length, 0);
  for (const builder of unrelatedBuilders) assert.equal(builder.mock.calls.length, 0);
  // The next canonical wearable change uses the existing wearable-only owner.
  await appendFile(shard, `${JSON.stringify(observation("evt_upgrade_new", "garmin", "2026-05-05", "steps", 9000, "count"))}\n`);
  const published = await rebuild.readFreshWearableSummaryRows(root, {});
  assert.equal(publishSpy.mock.calls.length, 1);
  for (const builder of unrelatedBuilders) assert.equal(builder.mock.calls.length, 0);
  assert.ok(published.rows.every(row => !row.summaryJson.includes('"reasons"')));
  const after = inspectProjection(root);
  assert.deepEqual(after.global, before.global);
  assert.deepEqual(after.globalMeta, before.globalMeta);
  assert.equal(after.currentSchema, true);
});
