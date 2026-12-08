import assert from "node:assert/strict";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { initializeVault, withCanonicalWriteLock } from "@murphai/core";
import { afterEach, test, vi } from "vitest";
import * as query from "../src/query-projection.ts";
import { readPublicSourceWindow, isManualMetricSource, type MetricPoint } from "../src/index.ts";
import * as composition from "../src/projection/wearable-summary-compose.ts";
import { createWearableSummaryEncoder } from "../src/projection/wearable-summary-shapes.ts";
import * as source from "../src/vault-source.ts";
import * as summaries from "../src/summaries.ts";
import * as metrics from "../src/metrics/projection.ts";
import * as candidates from "../src/wearables/candidates.ts";
import * as searchStore from "../src/projection/search-store.ts";
import * as metricStore from "../src/projection/metric-store.ts";
import * as wearableStore from "../src/projection/wearable-summary-store.ts";
import * as search from "../src/search-shared.ts";
import * as projector from "../src/projection/wearable-summary-projector.ts";
import { publishQueryProjectionSections } from "../src/projection/rebuild.ts";
import { readFreshQueryProjectionSections, readProjectionStatus } from "../src/projection/freshness.ts";
import {
  currentQueryProjectionLocation, queryProjectionSectionPath, publishQueryProjectionSection,
  openQueryProjectionSection, QUERY_PROJECTION_SECTION_NAMES, QUERY_PROJECTION_SQLITE_VERSION,
  QUERY_PROJECTION_SCHEMA_ID, QUERY_PROJECTION_CERTIFICATE_KEY,
  type QueryProjectionSection,
} from "../src/projection/schema.ts";
import { listStoredMetricPoints } from "../src/projection/metric-store.ts";
import { readStoredVaultSource } from "../src/projection/entity-store.ts";
import { readWearableSummaryRows } from "../src/projection/wearable-summary-store.ts";

const sectionTables = {
  entities: ["query_entities", "query_search_document", "query_search_fts"],
  metrics: ["query_metric_payloads", "query_metric_points", "query_metric_targets"],
  wearables: ["query_wearable_summary_shapes", "query_wearable_summaries"],
};

const roots: string[] = [];
const eventPath = "ledger/events/2026/2026-07.jsonl";
const samplePath = "ledger/metric-samples/glucose/2026/2026-07.jsonl";
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function tempRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), "query-sections-"));
  roots.push(root);
  return root;
}

// Same canonical sample and sleep shapes as query.test and the sleep-pattern
// runtime fixture; use real strict source reads for every publication.
async function fixture() {
  const root = await tempRoot();
  await initializeVault({ vaultRoot: root, timezone: "UTC", createdAt: "2026-07-01T00:00:00Z" });
  const events = [{
    schemaVersion: "murph.event.v1", id: "evt_sections_steps", kind: "observation", source: "device",
    title: "Synthetic steps", occurredAt: "2026-07-10T12:00:00Z", recordedAt: "2026-07-10T12:05:00Z",
    dayKey: "2026-07-10", metric: "steps", unit: "count", value: 8000,
    externalRef: { system: "garmin", resourceType: "daily", resourceId: "sections-steps" },
  }, {
    schemaVersion: "murph.event.v1", id: "evt_sections_sleep", kind: "sleep_session", source: "device",
    title: "Synthetic sleep", occurredAt: "2026-07-10T03:00:00Z", recordedAt: "2026-07-10T11:05:00Z",
    dayKey: "2026-07-10", startAt: "2026-07-10T03:00:00Z", endAt: "2026-07-10T11:00:00Z",
    durationMinutes: 480, sleepType: "main_sleep",
    externalRef: { system: "oura", resourceType: "sleep", resourceId: "sections-sleep" },
  }];
  const samples = [
    { id: "smp_sections_derived", quality: "derived", value: 104, recordedAt: "2026-07-10T12:00:00Z" },
    { id: "smp_sections_raw", quality: "raw", value: 999, recordedAt: "2026-07-11T12:00:00Z" },
  ].map(sample => ({ schemaVersion: "murph.metric-sample.v1", metric: "glucose", source: "device",
    unit: "mg_dL", dayKey: sample.recordedAt.slice(0, 10), ...sample }));
  for (const [relativePath, rows] of [[eventPath, events], [samplePath, samples]] as const) {
    await mkdir(path.dirname(path.join(root, relativePath)), { recursive: true });
    await writeFile(path.join(root, relativePath), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  return { root, events };
}

const readers: Record<QueryProjectionSection, (root: string) => Promise<unknown>> = {
  entities: root => query.searchVaultRuntime(root, "glucose", { kinds: ["sample_summary"] }),
  metrics: root => query.listMetricPointsRuntime(root, { metricKey: "steps", limit: null }),
  wearables: root => query.summarizeWearableSourceHealthRuntime(root),
};
async function fresh(root: string) {
  return [...await readFreshQueryProjectionSections(currentQueryProjectionLocation(root), await source.listCanonicalSourceManifest(root))];
}

for (const first of QUERY_PROJECTION_SECTION_NAMES) {
  test(`${first} can publish first without creating or certifying other sections`, async () => {
    const { root } = await fixture();
    const result = await readers[first](root);
    if (Array.isArray(result)) assert.ok(result.length > 0);
    else assert.ok(result && typeof result === "object" && "total" in result && Number(result.total) > 0);
    assert.deepEqual(await fresh(root), [first]);
    const location = currentQueryProjectionLocation(root);
    for (const section of QUERY_PROJECTION_SECTION_NAMES) {
      assert.equal(existsSync(queryProjectionSectionPath(location, section)), section === first);
    }
    const database = openQueryProjectionSection(location, first);
    try {
      for (const section of QUERY_PROJECTION_SECTION_NAMES) {
        for (const table of sectionTables[section]) {
          assert.equal(Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table)), section === first);
        }
      }
      assert.deepEqual(database.prepare("SELECT key FROM query_meta WHERE key LIKE '%manifest%' ").all().map(row => row.key), [QUERY_PROJECTION_CERTIFICATE_KEY]);
    } finally { database.close(); }
    const status = await query.getQueryProjectionStatus(root);
    assert.equal(status.exists, true);
    assert.equal(status.schemaVersion, QUERY_PROJECTION_SCHEMA_ID);
    assert.equal(status.dbPath, ".runtime/projections/query-entities.sqlite");
    assert.equal(status.fresh, false);
    assert.equal(status.entityCount > 0, first === "entities");
    assert.equal(status.searchDocumentCount > 0, first === "entities");
    if (first === "entities") assert.ok(status.builtAt);
    else assert.deepEqual([status.entityCount, status.searchDocumentCount, status.builtAt], [0, 0, null]);
    for (const section of QUERY_PROJECTION_SECTION_NAMES.filter(section => section !== first)) {
      await readers[section](root);
      assert.equal((await query.getQueryProjectionStatus(root)).fresh, (await fresh(root)).length === 3);
    }
    assert.deepEqual(await fresh(root), QUERY_PROJECTION_SECTION_NAMES);
    const complete = await query.getQueryProjectionStatus(root);
    assert.equal(complete.exists, true);
    assert.equal(complete.schemaVersion, QUERY_PROJECTION_SCHEMA_ID);
    assert.ok(complete.entityCount > 0 && complete.searchDocumentCount > 0 && complete.builtAt);
    assert.equal(complete.fresh, true);
  });
}

test("publication leaves audit records unread", async () => {
  const { root } = await fixture();
  await mkdir(path.join(root, "audit/2026"), { recursive: true });
  await writeFile(path.join(root, "audit/2026/2026-07.jsonl"), "not an audit record\n");
  // The default strict read still covers audits, and rejects this one.
  await assert.rejects(source.readVaultSourceStrict(root));
  assert.equal((await source.readVaultSourceStrict(root, { audits: false })).entities.some(entity => entity.family === "audit"), false);
  const rebuilt = await query.rebuildQueryProjection(root);
  assert.equal(rebuilt.fresh, true);
  assert.deepEqual(await fresh(root), QUERY_PROJECTION_SECTION_NAMES);
});

test("entities retain display-grade summary IDs, filters and citations without metric or wearable work", async () => {
  const { root } = await fixture();
  const dataset = vi.spyOn(candidates, "collectWearableDataset");
  const metric = vi.spyOn(metrics, "buildMetricProjection");
  const wearable = vi.spyOn(projector, "buildWearableSummaryProjectionFromDataset");
  const scoped = await query.searchVaultRuntime(root, "glucose", { streams: ["glucose"] });
  assert.doesNotMatch(JSON.stringify(scoped), /999|smp_sections_raw|sample-summary:2026-07-11/u);
  const result = await query.searchVaultRuntime(root, "glucose", { streams: ["glucose"], kinds: ["sample_summary"] });
  assert.equal(result.total, 1);
  assert.equal(result.hits[0]?.recordId, "sample-summary:2026-07-10:glucose:mg_dL");
  assert.equal(result.hits[0]?.kind, "sample_summary");
  assert.equal(result.hits[0]?.recordType, "sample");
  assert.equal(result.hits[0]?.citation.path, samplePath);
  assert.deepEqual(await query.searchVaultRuntime(root, "glucose", { kinds: ["sample_summary"] }), result);
  assert.equal((await query.searchVaultRuntime(root, "glucose", { streams: ["heart_rate"] })).total, 0);
  assert.doesNotMatch(JSON.stringify(result), /999|smp_sections_raw|sample-summary:2026-07-11/u);
  assert.equal(dataset.mock.calls.length, 0);
  assert.equal(metric.mock.calls.length, 0);
  assert.equal(wearable.mock.calls.length, 0);
  await query.rebuildQueryProjection(root);
  assert.deepEqual(await query.searchVaultRuntime(root, "glucose", { streams: ["glucose"], kinds: ["sample_summary"] }), result);
});

test("entities and metrics share one strict read and one sample summarization", async () => {
  const { root } = await fixture();
  const read = vi.spyOn(source, "readVaultSourceStrict");
  const summarize = vi.spyOn(summaries, "summarizeDailySamples");
  const dataset = vi.spyOn(candidates, "collectWearableDataset");
  await publishQueryProjectionSections(root, ["entities", "metrics"], () => undefined);
  assert.equal(read.mock.calls.length, 1);
  assert.equal(summarize.mock.calls.length, 1);
  assert.equal(dataset.mock.calls.length, 1);
  assert.deepEqual(await fresh(root), ["entities", "metrics"]);
  await publishQueryProjectionSections(root, ["entities", "metrics"], () => undefined);
  assert.equal(read.mock.calls.length, 1, "fresh sections reuse their publication");
});

test("an empty manifest cannot certify absent sections or merely created tables", async () => {
  const root = await tempRoot();
  assert.deepEqual(await source.listCanonicalSourceManifest(root), []);
  assert.deepEqual(await fresh(root), []);
  await readers.wearables(root);
  const database = new DatabaseSync(queryProjectionSectionPath(currentQueryProjectionLocation(root), "entities"));
  try { database.exec("CREATE TABLE query_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"); }
  finally { database.close(); }
  assert.deepEqual(await fresh(root), ["wearables"]);
  assert.equal((await query.getQueryProjectionStatus(root)).fresh, false);
  await readers.entities(root);
  assert.deepEqual(await fresh(root), ["entities", "wearables"]);
  assert.equal((await query.getQueryProjectionStatus(root)).fresh, false);
  await readers.metrics(root);
  assert.equal((await query.getQueryProjectionStatus(root)).fresh, true);
});

test("provider-specific metric reads refresh wearable rows after a metrics-only refresh", async () => {
  const { root, events } = await fixture();
  await query.rebuildQueryProjection(root);
  const input = { metricKeys: ["steps"], providers: ["garmin"] };
  const before = await query.listMetricPointsByPublicSourceRuntime(root, input);
  await withCanonicalWriteLock(root, () => appendFile(path.join(root, eventPath), JSON.stringify({
    ...events[0], value: 9100, lifecycle: { revision: 2 }, recordedAt: "2026-07-12T12:00:00Z",
  }) + "\n"));
  await readers.metrics(root);
  assert.deepEqual(await fresh(root), ["metrics"]);
  const current = await query.listMetricPointsByPublicSourceRuntime(root, input);
  assert.notDeepEqual(current, before);
  assert.equal(current[0]?.points[0]?.value, 9100);
  assert.deepEqual(await fresh(root), ["metrics", "wearables"]);
  await query.rebuildQueryProjection(root);
  assert.deepEqual(await query.listMetricPointsByPublicSourceRuntime(root, input), current);
});

test("sleep pattern uses changed canonical timezone after wearables-only publication", async () => {
  const { root } = await fixture();
  await query.rebuildQueryProjection(root);
  const metadataPath = path.join(root, "vault.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  await withCanonicalWriteLock(root, () => writeFile(metadataPath, JSON.stringify({ ...metadata, timezone: "America/New_York" })));
  await readers.wearables(root);
  const build = vi.spyOn(summaries, "summarizeDailySamples");
  const result = await query.summarizeWearableSleepPatternRuntime(root, { date: "2026-07-10", now: "2026-07-11T12:00:00Z" });
  assert.equal(result.reportingTimeZone, "America/New_York");
  assert.equal(result.reportingTimeZoneSource, "vault_metadata");
  assert.equal(result.bedtime.medianLocalTime, "23:00");
  assert.equal(result.wakeTime.medianLocalTime, "07:00");
  assert.deepEqual(await fresh(root), ["wearables"]);
  assert.equal(build.mock.calls.length, 0);
  assert.equal(readStoredVaultSource(currentQueryProjectionLocation(root)).metadata?.timezone, "UTC");
});

// Malformed unrelated goal frontmatter + stale event reads without publication
// remain covered by vault-usecases/test/event-list-contract.test.ts and
// blood-test-focused.test.ts; their lock/order assertions stay in those owners.

test("forced publication after partial generations equals a fresh full store, table for table", async () => {
  const { root, events } = await fixture();
  await readers.entities(root);
  await withCanonicalWriteLock(root, () => appendFile(path.join(root, eventPath), JSON.stringify({
    ...events[0], value: 9200, lifecycle: { revision: 2 }, recordedAt: "2026-07-12T12:00:00Z",
  }) + "\n"));
  await readers.metrics(root);
  await readers.wearables(root);
  // A copied partial cache retains independent generations without certifying
  // the stale entity rows. The source manifest comes from unchanged canonicals.
  const restored = currentQueryProjectionLocation(await tempRoot());
  for (const section of QUERY_PROJECTION_SECTION_NAMES) {
    const destination = queryProjectionSectionPath(restored, section);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(queryProjectionSectionPath(currentQueryProjectionLocation(root), section), destination);
  }
  const manifest = await source.listCanonicalSourceManifest(root);
  assert.deepEqual([...await readFreshQueryProjectionSections(restored, manifest)], ["metrics", "wearables"]);
  assert.equal((await readProjectionStatus(restored, manifest))?.fresh, false);
  await query.rebuildQueryProjection(root);
  const reference = currentQueryProjectionLocation(await tempRoot());
  await publishQueryProjectionSections(root, QUERY_PROJECTION_SECTION_NAMES, () => undefined, { location: reference, force: true });
  for (const section of QUERY_PROJECTION_SECTION_NAMES) {
    const actual = openQueryProjectionSection(currentQueryProjectionLocation(root), section);
    const expected = openQueryProjectionSection(reference, section);
    try {
      for (const table of sectionTables[section]) {
        const order = table === "query_metric_points" ? "metric_key, effective_date DESC, observed_at DESC, id" : "rowid";
        assert.deepEqual(actual.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all(),
          expected.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all(), table);
      }
    } finally { actual.close(); expected.close(); }
  }
});

// A section file gets its tables, rows, certificate and version in one
// transaction and is never modified, so there is no table-presence check.
test("a direct read of an unpublished section fails closed", async () => {
  const { root } = await fixture();
  const location = currentQueryProjectionLocation(root);
  await readers.wearables(root);
  assert.throws(() => readStoredVaultSource(location), /is missing.*Rebuild the projection/u);
  assert.throws(() => listStoredMetricPoints(location, {}), /is missing.*Rebuild the projection/u);
  assert.deepEqual(await fresh(root), ["wearables"]);
});


test("section builds use an in-memory journal, 8192-byte pages and no disk sidecars", async () => {
  const location = currentQueryProjectionLocation(await tempRoot());
  const file = queryProjectionSectionPath(location, "entities");
  publishQueryProjectionSection(location, "entities", "[]", database => {
    assert.equal(database.prepare("PRAGMA journal_mode").get()?.journal_mode, "memory");
    assert.equal(database.prepare("PRAGMA page_size").get()?.page_size, 8192);
    assert.deepEqual(readdirSync(path.dirname(file)), [path.basename(file) + ".tmp"]);
  });
  assert.deepEqual(readdirSync(path.dirname(file)), [path.basename(file)]);
  const database = openQueryProjectionSection(location, "entities");
  try {
    assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, QUERY_PROJECTION_SQLITE_VERSION);
    assert.equal(database.prepare("PRAGMA page_size").get()?.page_size, 8192);
    assert.equal(database.prepare("SELECT value FROM query_meta WHERE key = ?").get(QUERY_PROJECTION_CERTIFICATE_KEY)?.value, "[]");
    assert.throws(() => database.exec("DELETE FROM query_meta"), /readonly/u);
  } finally { database.close(); }
});

test("interrupted temporary builds are replaced on the next publication", async () => {
  const location = currentQueryProjectionLocation(await tempRoot());
  const file = queryProjectionSectionPath(location, "metrics");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file + ".tmp", "incomplete interrupted build");
  publishQueryProjectionSection(location, "metrics", "[]", () => undefined);
  assert.deepEqual(readdirSync(path.dirname(file)), [path.basename(file)]);
  const database = openQueryProjectionSection(location, "metrics");
  try { assert.equal(database.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok"); }
  finally { database.close(); }
});

function sectionFiles(root: string) {
  const location = currentQueryProjectionLocation(root);
  return QUERY_PROJECTION_SECTION_NAMES.map(section => queryProjectionSectionPath(location, section));
}

test("all staged section files equal independently built sections byte for byte", async () => {
  const { root } = await fixture();
  const reference = await tempRoot();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-07-12T12:00:00Z"));
    for (const section of QUERY_PROJECTION_SECTION_NAMES) {
      await publishQueryProjectionSections(root, [section], () => undefined, { location: { vaultRoot: reference } });
    }
    await query.rebuildQueryProjection(root);
    assert.deepEqual(await Promise.all(sectionFiles(root).map(file => readFile(file))),
      await Promise.all(sectionFiles(reference).map(file => readFile(file))));
  } finally {
    vi.useRealTimers();
  }
});

test("a final entity write failure preserves every published file and the next rebuild succeeds", async () => {
  const { root, events } = await fixture();
  await query.rebuildQueryProjection(root);
  const files = sectionFiles(root);
  const previous = await Promise.all(files.map(file => readFile(file)));
  await withCanonicalWriteLock(root, () => appendFile(path.join(root, eventPath), JSON.stringify({
    ...events[0], value: 9300, lifecycle: { revision: 2 }, recordedAt: "2026-07-12T12:00:00Z",
  }) + "\n"));
  const metricsWritten = vi.spyOn(metricStore, "insertMetricPoints");
  const wearablesDerived = vi.spyOn(projector, "buildWearableSummaryProjectionFromDataset");
  const wearablesWritten = vi.spyOn(wearableStore, "insertWearableSummaryRows");
  const searchDerived = vi.spyOn(search, "materializeSearchDocuments");
  const insert = searchStore.insertSearchDocuments;
  const failure = new Error("Synthetic search insertion failure");
  const fail = vi.spyOn(searchStore, "insertSearchDocuments").mockImplementation((...args) => {
    insert(...args);
    throw failure;
  });
  const capture = vi.fn();
  await assert.rejects(publishQueryProjectionSections(root, QUERY_PROJECTION_SECTION_NAMES, capture), error => error === failure);
  assert.equal(capture.mock.calls.length, 0);
  assert.ok(metricsWritten.mock.invocationCallOrder[0]! < wearablesDerived.mock.invocationCallOrder[0]!);
  assert.ok(wearablesWritten.mock.invocationCallOrder[0]! < searchDerived.mock.invocationCallOrder[0]!);
  assert.deepEqual(await Promise.all(files.map(file => readFile(file))), previous);
  assert.deepEqual(readdirSync(path.dirname(files[0]!)).sort(), files.map(file => path.basename(file)).sort());
  assert.deepEqual(await fresh(root), []);
  fail.mockRestore();
  await publishQueryProjectionSections(root, QUERY_PROJECTION_SECTION_NAMES, capture);
  assert.equal(capture.mock.calls.length, 1);
  assert.deepEqual(await fresh(root), QUERY_PROJECTION_SECTION_NAMES);
  assert.equal(listStoredMetricPoints(currentQueryProjectionLocation(root), { metricKey: "steps" })[0]?.value, 9300);
});

test("a failed certificate write preserves the entire tentative batch", async () => {
  const { root } = await fixture();
  await withCanonicalWriteLock(root, () => query.rebuildQueryProjection(root));
  const files = sectionFiles(root);
  const previous = await Promise.all(files.map(file => readFile(file)));
  const schema = await import("../src/projection/schema.ts");
  const write = schema.writeMeta;
  const failure = new Error("Synthetic batch certification failure");
  let stamps = 0;
  const fail = vi.spyOn(schema, "writeMeta").mockImplementation((database, key, value) => {
    write(database, key, value);
    if (key === QUERY_PROJECTION_CERTIFICATE_KEY && ++stamps === 2) throw failure;
  });
  const read = vi.spyOn(source, "readVaultSourceStrict");
  const capture = vi.fn();
  await assert.rejects(publishQueryProjectionSections(root, QUERY_PROJECTION_SECTION_NAMES, capture), error => error === failure);
  assert.equal(capture.mock.calls.length, 0);
  assert.deepEqual(await Promise.all(files.map(file => readFile(file))), previous);
  fail.mockRestore();
  await publishQueryProjectionSections(root, QUERY_PROJECTION_SECTION_NAMES, capture);
  assert.equal(read.mock.calls.length, 0);
  assert.equal(capture.mock.calls.length, 1);
  assert.deepEqual(await fresh(root), QUERY_PROJECTION_SECTION_NAMES);
});

test("a malformed entities source leaves even matching tentative sections untouched", async () => {
  const { root } = await fixture();
  await withCanonicalWriteLock(root, () => query.rebuildQueryProjection(root));
  const files = sectionFiles(root);
  const previous = await Promise.all(files.map(file => readFile(file)));
  const food = path.join(root, "bank/foods/broken.md");
  await mkdir(path.dirname(food), { recursive: true });
  await writeFile(food, "---\ntitle: Unclosed fixture\n");
  const capture = vi.fn();
  await assert.rejects(publishQueryProjectionSections(root, ["metrics", "wearables", "entities"], capture));
  assert.equal(capture.mock.calls.length, 0);
  assert.deepEqual(await Promise.all(files.map(file => readFile(file))), previous);
  assert.deepEqual(await fresh(root), []);
});

for (const section of QUERY_PROJECTION_SECTION_NAMES) {
  for (const state of ["v38", "corrupt"] as const) {
    test(`${section} reader replaces a ${state} section without changing other files`, async () => {
      const { root } = await fixture();
      await query.rebuildQueryProjection(root);
      const expected = await readers[section](root);
      const location = currentQueryProjectionLocation(root);
      const otherSections = QUERY_PROJECTION_SECTION_NAMES.filter(name => name !== section);
      const before = await Promise.all(otherSections.map(name => readFile(queryProjectionSectionPath(location, name))));
      const file = queryProjectionSectionPath(location, section);
      if (state === "corrupt") await writeFile(file, "synthetic corrupt section");
      else {
        const database = new DatabaseSync(file);
        try { database.exec("PRAGMA user_version = 38"); } finally { database.close(); }
      }
      assert.deepEqual(await fresh(root), otherSections);
      assert.deepEqual(await readers[section](root), expected);
      assert.deepEqual(await fresh(root), QUERY_PROJECTION_SECTION_NAMES);
      assert.deepEqual(await Promise.all(otherSections.map(name => readFile(queryProjectionSectionPath(location, name)))), before);
    });
  }
}

test("a legacy shared query.sqlite is ignored and left byte-identical", async () => {
  const { root } = await fixture();
  const legacy = path.join(root, ".runtime/projections/query.sqlite");
  await mkdir(path.dirname(legacy), { recursive: true });
  const database = new DatabaseSync(legacy);
  try { database.exec("CREATE TABLE legacy (value TEXT); INSERT INTO legacy VALUES ('synthetic'); PRAGMA user_version = 38"); }
  finally { database.close(); }
  const before = await readFile(legacy);
  assert.equal((await query.getQueryProjectionStatus(root)).exists, false);
  assert.deepEqual(await fresh(root), []);
  await query.rebuildQueryProjection(root);
  assert.deepEqual(await fresh(root), QUERY_PROJECTION_SECTION_NAMES);
  assert.deepEqual(await readFile(legacy), before);
});

test("each manifest tracks exactly its canonical file families, including shared event archives", async () => {
  const { VAULT_LAYOUT: layout, VAULT_QUERY_SOURCE: sources } = await import("@murphai/contracts");
  const root = await tempRoot();
  const events = ["2026-07.jsonl", "2026-08.jsonl.gz", "2026-09.jsonl.br"]
    .map(name => path.posix.join(layout.eventLedgerDirectory, "2026", name));
  const sample = path.posix.join(layout.metricSampleLedgerDirectory, "glucose", "2026-07.jsonl");
  const assessment = path.posix.join(layout.assessmentLedgerDirectory, "2026-07.jsonl");
  const markdown = sources.markdownRoots.map(dir => path.posix.join(dir, "fixture.md"));
  const files = [...sources.optionalFiles, ...events, sample, assessment, ...markdown];
  for (const file of [...files, layout.memoryDocument, layout.preferencesDocument, "audit/2026/2026-07.jsonl"]) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), "");
  }
  const wearable = [layout.metadata, ...events, sample];
  const expected = {
    entities: files,
    metrics: [...wearable, path.posix.join(layout.goalsDirectory, "fixture.md")],
    wearables: wearable,
  };
  for (const section of QUERY_PROJECTION_SECTION_NAMES) {
    const manifest = await source.listCanonicalSourceManifest(root, { section });
    assert.deepEqual(manifest.map(entry => entry.relativePath), expected[section].sort());
    assert.deepEqual(source.manifestForSection(await source.listCanonicalSourceManifest(root), section), manifest);
  }
});

test("unrelated malformed documents leave wearable and metric generations readable; goals affect only metrics and entities", async () => {
  const { root } = await fixture();
  await query.rebuildQueryProjection(root);
  const before = await Promise.all([readers.wearables(root), readers.metrics(root)]);
  const file = path.join(root, "bank/foods/broken.md");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "---\ntitle: Unclosed fixture\n");
  const read = vi.spyOn(source, "readVaultSourceStrict");
  assert.deepEqual(await fresh(root), ["metrics", "wearables"]);
  assert.deepEqual(await Promise.all([readers.wearables(root), readers.metrics(root)]), before);
  assert.equal(read.mock.calls.length, 0);
  await assert.rejects(readers.entities(root));
  const location = currentQueryProjectionLocation(root);
  for (const section of ["wearables", "metrics"] as const) {
    await rm(queryProjectionSectionPath(location, section));
    assert.deepEqual(await readers[section](root), before[section === "wearables" ? 0 : 1]);
  }
  const goal = path.join(root, "bank/goals/broken.md");
  await mkdir(path.dirname(goal), { recursive: true });
  await writeFile(goal, "---\ntitle: Unclosed fixture\n");
  assert.deepEqual(await fresh(root), ["wearables"]);
  await assert.rejects(readers.metrics(root));
  assert.deepEqual(await readers.wearables(root), before[0]);
});

test("a certified provider batch opens one wearable file across all providers and a journal edit", async () => {
  const { root } = await fixture();
  await query.rebuildQueryProjection(root);
  const batch = () => query.listMetricPointsByPublicSourceRuntime(root, {
    metricKeys: ["steps"], providers: ["oura", "garmin"],
  });
  const expected = await batch();
  await writeFile(path.join(root, "journal/changed.md"), "# Synthetic edit");
  const runtime = await import("@murphai/runtime-state/node");
  const open = vi.spyOn(runtime, "openSqliteRuntimeDatabase");
  const build = vi.spyOn(source, "readVaultSourceStrict");
  assert.deepEqual(await batch(), expected);
  assert.deepEqual(open.mock.calls.map(([file]) => path.basename(file)), ["query-wearables.sqlite"]);
  assert.equal(build.mock.calls.length, 0);
});

test("public source windows match independent reads with one summary, dictionary and metric query", async () => {
  const { root, events } = await fixture();
  const extraEvents = [
    { ...events[0], id: "evt_second_daily", externalRef: { system: "oura", resourceType: "daily", resourceId: "second" }, value: 1700 },
    { ...events[0], id: "evt_stage_entry", source: "manual", externalRef: undefined, metric: "deep-sleep-minutes", unit: "minutes", value: 83 },
  ];
  await appendFile(path.join(root, eventPath), extraEvents.map(event => JSON.stringify(event)).join("\n") + "\n");
  const range = { from: "2026-07-10", to: "2026-07-10" };
  const keys = ["deep-sleep-minutes", "steps", "total-sleep-minutes", "workout-minutes"];
  const includeStoredPoint = (point: MetricPoint) => isManualMetricSource(point.provenance.sourceLabel);
  const health = await query.summarizeWearableSourceHealthRuntime(root, range);
  const providers = health.map(row => row.provider).sort();
  const expected = new Map<string, MetricPoint[]>();
  for (const metricKey of keys) {
    const wearable = await query.listMetricPointsByPublicSourceRuntime(root, { ...range, providers, metricKeys: [metricKey] });
    const stored = await query.listMetricPointsRuntime(root, { ...range, metricKey, limit: null });
    expected.set(metricKey, [...wearable.flatMap(group => group.points), ...stored.filter(includeStoredPoint)]);
  }
  assert.equal(expected.get("steps")?.length, 2);
  assert.ok(expected.get("deep-sleep-minutes")?.some(includeStoredPoint));
  const expectedSleep = new Map();
  for (const { provider, sleepNights } of health) {
    if (!sleepNights) continue;
    const nights = await query.summarizeWearableSleepRuntime(root, { ...range, providers: [provider] });
    expectedSleep.set(provider, nights.map(({ date, sleepStartAt, sleepEndAt, sleepType, sleepState }) =>
      ({ date, sleepStartAt, sleepEndAt, sleepType, sleepState })));
  }
  assert.ok(expectedSleep.size > 0);
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const compose = vi.spyOn(composition, "composePublicWearableSummaryBundleFromStoredRows");
  const derive = vi.spyOn(metrics, "buildWearableMetricEvidenceFromBundle");
  const result = await readPublicSourceWindow(root, { ...range, metricKeys: [...keys, "steps"], includeSleepTimes: true, includeStoredPoint });
  for (const key of keys) assert.equal(JSON.stringify(result.metricPoints([key])), JSON.stringify(expected.get(key)));
  assert.deepEqual(result.sleepTimesByProvider, expectedSleep);
  const statementsFor = (table: string) => prepare.mock.calls.filter(([sql]) => sql.includes(`FROM ${table}`));
  assert.equal(statementsFor("query_wearable_summaries").length, 1);
  assert.equal(statementsFor("query_wearable_summary_shapes").length, 1);
  assert.equal(statementsFor("query_metric_points").length, 1);
  assert.equal(compose.mock.calls.filter(([, , options]) => options?.sourceHealthOnly).length, 1);
  assert.equal(derive.mock.calls.length, providers.length);

  prepare.mockClear();
  const sleepOnly = await readPublicSourceWindow(root, { ...range, metricKeys: [], includeSleepTimes: true });
  assert.deepEqual(sleepOnly.sleepTimesByProvider, expectedSleep);
  assert.equal(statementsFor("query_metric_points").length, 0);
  assert.equal(derive.mock.calls.length, providers.length);
});

test("a malformed provider summary fails the window even when its broken field was not requested", async () => {
  const { root } = await fixture();
  await query.rebuildQueryProjection(root);
  const location = currentQueryProjectionLocation(root);
  const [row] = readWearableSummaryRows(location, { providers: ["garmin"], summaryKinds: ["activity"] }).rows;
  assert.ok(row);
  const summary = JSON.parse(row.summaryJson);
  delete summary.walkingAverageHeartRate;
  const db = new DatabaseSync(queryProjectionSectionPath(location, "wearables"));
  try {
    const encode = createWearableSummaryEncoder(db);
    db.prepare("UPDATE query_wearable_summaries SET summary_json = ? WHERE id = ?").run(encode(JSON.stringify(summary)), row.id);
  } finally {
    db.close();
  }
  const request = { from: "2026-07-10", to: "2026-07-10", metricKeys: ["steps"] };
  await assert.rejects(query.listMetricPointsByPublicSourceRuntime(root, { ...request, providers: ["garmin"] }));
  await assert.rejects(readPublicSourceWindow(root, request));
});

test("a corrupt fallback point fails its metric and preserves other complete series", async () => {
  const { root, events } = await fixture();
  await appendFile(path.join(root, eventPath), JSON.stringify({
    ...events[0], id: "evt_window_hrv", metric: "hrv-rmssd", value: 42, unit: "ms",
  }) + "\n");
  await query.rebuildQueryProjection(root);
  const db = new DatabaseSync(queryProjectionSectionPath(currentQueryProjectionLocation(root), "metrics"));
  try {
    assert.ok(db.prepare("UPDATE query_metric_points SET grain = 'invalid' WHERE metric_key = 'steps'").run().changes);
  } finally {
    db.close();
  }
  const window = await readPublicSourceWindow(root, {
    from: "2026-07-10", to: "2026-07-10", metricKeys: ["steps", "hrv-rmssd"],
  });
  assert.throws(() => window.metricPoints(["steps"]), /grain/u);
  assert.ok(window.metricPoints(["hrv-rmssd"]).length);
});

test("failed post-commit certification preserves tentative bytes and retries without rederiving rows", async () => {
  const { root } = await fixture();
  const expected = await withCanonicalWriteLock(root, () => readers.wearables(root));
  const file = queryProjectionSectionPath(currentQueryProjectionLocation(root), "wearables");
  const tentative = await readFile(file);
  assert.deepEqual(await fresh(root), []);
  const runtime = await import("@murphai/runtime-state/node");
  const open = runtime.openSqliteRuntimeDatabase;
  const failure = new Error("Synthetic certificate failure");
  const fail = vi.spyOn(runtime, "openSqliteRuntimeDatabase").mockImplementation((file, options) => {
    if (file.endsWith(".tmp")) throw failure;
    return open(file, options);
  });
  const build = vi.spyOn(source, "readVaultSourceStrict");
  await assert.rejects(readers.wearables(root), error => error === failure);
  assert.deepEqual(await readFile(file), tentative);
  fail.mockRestore();
  assert.deepEqual(await readers.wearables(root), expected);
  assert.deepEqual(await fresh(root), ["wearables"]);
  assert.equal(build.mock.calls.length, 0);
});

test("a shard disappearing during unlocked discovery gets a locked recheck", async () => {
  const { root } = await fixture();
  const expected = await readers.wearables(root);
  vi.spyOn(source, "listCanonicalSourceManifest").mockRejectedValueOnce(
    Object.assign(new Error("Synthetic shard rotation"), { code: "ENOENT" }),
  );
  const locked = vi.spyOn(source, "listLockedProjectionSources");
  const rebuild = vi.spyOn(source, "readVaultSourceStrict");
  assert.deepEqual(await readers.wearables(root), expected);
  assert.equal(locked.mock.calls.length, 1);
  assert.equal(rebuild.mock.calls.length, 0);
});

test("projection status reports committed tentative entity counts and hides mismatched tentative rollback rows", async () => {
  const { root } = await fixture();
  await withCanonicalWriteLock(root, () => query.listCanonicalEntitiesRuntime(root));
  const committed = await query.getQueryProjectionStatus(root);
  assert.equal(committed.exists, true);
  assert.equal(committed.fresh, false);
  assert.ok(committed.builtAt);
  assert.ok(committed.entityCount > 0);
  assert.ok(committed.searchDocumentCount > 0);

  await writeFile(path.join(root, "journal/rollback-mismatch.md"), "# Synthetic mismatch");
  const mismatched = await query.getQueryProjectionStatus(root);
  assert.equal(mismatched.exists, true);
  assert.equal(mismatched.fresh, false);
  assert.equal(mismatched.builtAt, null);
  assert.equal(mismatched.entityCount, 0);
  assert.equal(mismatched.searchDocumentCount, 0);
});
