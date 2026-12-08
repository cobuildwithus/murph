import * as metricStore from "../src/projection/metric-store.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

import { addMeal, initializeVault } from "@murphai/core";
import type { MetricPoint } from "@murphai/health-metrics";
import { openSqliteRuntimeDatabase, withImmediateTransaction } from "@murphai/runtime-state/node";
import { test, vi } from "vitest";

import { getQueryProjectionStatus, listCanonicalEntitiesRuntime, listMetricPointsRuntime, summarizeWearableSourceHealthRuntime, rebuildQueryProjection } from "../src/query-projection.ts";
import { readProjectionStatus } from "../src/projection/freshness.ts";
import { insertMetricPoints, listStoredMetricPoints } from "../src/projection/metric-store.ts";
import { currentQueryProjectionLocation, publishQueryProjectionSection, openQueryProjectionSection, queryProjectionSectionPath, QUERY_PROJECTION_SECTION_NAMES } from "../src/projection/schema.ts";
import { insertWearableSummaryRows, readWearableSummaryRows } from "../src/projection/wearable-summary-store.ts";
import { listCanonicalSourceManifest } from "../src/vault-source.ts";

function metricPoint(index: number, biomarkerKey: string | null): MetricPoint {
  return {
    id: `metric-point:synthetic:${index}`, schemaVersion: "murph.metric-point.v1",
    metricKey: biomarkerKey ? "apob" : "steps", biomarkerKey,
    value: index, canonicalValue: index, unit: "count", canonicalUnit: "count",
    textValue: null, comparator: null, observedAt: "2026-09-01T12:00:00Z",
    effectiveDate: "2026-09-01", recordedAt: null, reportedAt: null,
    grain: "day", statistic: "value", confidence: "high", context: {},
    source: { family: "event", kind: "observation", recordId: `evt_synthetic_${index}`,
      resultIndex: null, path: "ledger/events/2026/2026-09.jsonl" },
    provenance: { dataOrigin: null, externalRef: null, labName: null,
      provider: null, rawRefs: [], sourceLabel: null },
  };
}

test("sparse biomarker index preserves filtered and unfiltered metric reads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "murph-query-index-"));
  const location = currentQueryProjectionLocation(root);
  try {
    const points = Array.from({ length: 1000 }, (_, index) => metricPoint(index, null));
    points.push(metricPoint(1000, "biomarker:apob"));
    publishQueryProjectionSection(location, "metrics", "[]", database => {
      insertMetricPoints(database, points);
    });
    const published = openQueryProjectionSection(location, "metrics");
    try {
      const indexed = published.prepare(`
        SELECT count(*) AS count FROM query_metric_points
        INDEXED BY query_metric_points_biomarker_latest_idx
        WHERE biomarker_key IS NOT NULL
      `).get();
      assert.equal(indexed?.count, 1);
      const plan = published.prepare(`
        EXPLAIN QUERY PLAN SELECT id FROM query_metric_points
        WHERE biomarker_key = ? ORDER BY effective_date DESC, observed_at DESC, id ASC LIMIT 10
      `).all("biomarker:apob");
      assert.ok(plan.some(row => String(row.detail).includes("query_metric_points_biomarker_latest_idx")));
    } finally {
      published.close();
    }
    assert.deepEqual(listStoredMetricPoints(location, { biomarkerKey: "biomarker:apob" }), [points[1000]]);
    assert.equal(listStoredMetricPoints(location, { metricKey: "steps", limit: null }).length, 1000);
    assert.equal(listStoredMetricPoints(location, { limit: null }).length, 1001);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("replacement removes retired payload bytes while failed publication preserves the previous file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "murph-query-retired-"));
  const location = currentQueryProjectionLocation(root);
  const payload = Array.from({ length: 4096 }, (_, index) =>
    createHash("sha256").update(`synthetic-retired-${index}`).digest("hex")).join("");
  const summary = { id: "synthetic", providerScopeJson: "[]", providerScopeKey: "all",
    sortRank: 0, summaryDate: "2026-09-01", summaryJson: JSON.stringify({ payload }),
    summaryKind: "activity" as const };
  try {
    const publish = (json: string, fail = false) => publishQueryProjectionSection(location, "wearables", "[]", database => {
      insertWearableSummaryRows(database, [{ ...summary, summaryJson: json }]);
      if (fail) throw new Error("synthetic publication failure");
    });
    publish(summary.summaryJson);
    const file = queryProjectionSectionPath(location, "wearables");
    const before = await readFile(file);
    assert.throws(() => publish("{}", true), /synthetic publication failure/u);
    assert.deepEqual(await readFile(file), before);
    assert.equal(readWearableSummaryRows(location).rows[0]?.summaryJson, summary.summaryJson);
    publish("{}");
    assert.equal(readWearableSummaryRows(location).rows[0]?.summaryJson, "{}");
    const after = await readFile(file);
    assert.equal(after.includes(Buffer.from(payload.slice(4096, 4160))), false);
    assert.ok(deflateSync(after).length < deflateSync(before).length / 4,
      "retired high-entropy bytes should not inflate compressed snapshots");
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const version of [29, 30, 31, 32, 33]) {
test(`v${version} caches rebuild once and current SQLite bytes remain reusable after restore`, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "murph-query-storage-upgrade-"));
  try {
    await initializeVault({ vaultRoot: root });
    await addMeal({ vaultRoot: root, occurredAt: "2026-09-01T12:00:00Z", note: "Synthetic meal" });
    await rebuildQueryProjection(root);
    const before = await listCanonicalEntitiesRuntime(root);
    const location = currentQueryProjectionLocation(root);
    const database = openSqliteRuntimeDatabase(queryProjectionSectionPath(location, "metrics"), { journalMode: "DELETE" });
    try {
      // Recreate the physical layout of the previous cache generations.
      const pageSize = version < 31 ? 4096 : 8192;
      database.exec(`
        ALTER TABLE query_metric_points ADD COLUMN metric_point_json TEXT NOT NULL DEFAULT '{}';
        UPDATE query_metric_points SET metric_point_json = (
          SELECT metric_point_json FROM query_metric_payloads
          WHERE query_metric_payloads.payload_id = query_metric_points.payload_id
        );
        ALTER TABLE query_metric_points DROP COLUMN payload_id;
        DROP TABLE query_metric_payloads;
        PRAGMA page_size = ${pageSize}; VACUUM; PRAGMA user_version = ${version};
      `);
      assert.equal(database.prepare("PRAGMA page_size").get()?.page_size, pageSize);
      if (version === 29) {
        database.exec(`
          DROP INDEX query_metric_points_biomarker_latest_idx;
          CREATE INDEX query_metric_points_biomarker_latest_idx
            ON query_metric_points(biomarker_key, effective_date DESC, observed_at DESC);
        `);
      }
    } finally {
      database.close();
    }
    const oldEntities = openSqliteRuntimeDatabase(queryProjectionSectionPath(location, "entities"));
    try {
      oldEntities.exec(`PRAGMA user_version = ${version}`);
      for (const table of version < 31 ? ["query_entities", "query_search_document"] : []) {
        for (const column of ["date", "occurred_at"]) {
          oldEntities.exec(`CREATE INDEX ${table}_${column}_idx ON ${table}(${column})`);
        }
      }
    } finally { oldEntities.close(); }
    assert.equal((await getQueryProjectionStatus(root)).fresh, false);
    assert.deepEqual(await listCanonicalEntitiesRuntime(root), before);
    await listMetricPointsRuntime(root);
    await summarizeWearableSourceHealthRuntime(root);
    assert.equal((await getQueryProjectionStatus(root)).fresh, true);
    const current = openQueryProjectionSection(location, "metrics");
    try {
      assert.equal(current.prepare("PRAGMA page_size").get()?.page_size, 8192);
      assert.ok(current.prepare("PRAGMA table_info(query_metric_points)").all()
        .some(row => row.name === "payload_id"));
      assert.equal(current.prepare("PRAGMA index_list(query_metric_points)").all()
        .find(row => row.name === "query_metric_points_biomarker_latest_idx")?.partial, 1);
    } finally {
      current.close();
    }
    const restored = currentQueryProjectionLocation(path.join(root, "restored"));
    for (const section of QUERY_PROJECTION_SECTION_NAMES) {
      await mkdir(path.dirname(queryProjectionSectionPath(restored, section)), { recursive: true });
      await copyFile(queryProjectionSectionPath(location, section), queryProjectionSectionPath(restored, section));
    }
    assert.equal((await readProjectionStatus(restored, await listCanonicalSourceManifest(root)))?.fresh, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
}


test("shared metric payloads preserve full results, filters and restored SQLite reads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "murph-query-payloads-"));
  const location = currentQueryProjectionLocation(root);
  const points = Array.from({ length: 1200 }, (_, index): MetricPoint => {
    const point = metricPoint(index, index % 2 ? "biomarker:apob" : null);
    return {
      ...point,
      context: { fastingStatus: "fasting" },
      provenance: { ...point.provenance, provider: "synthetic", sourceLabel: "Repeated evidence" },
      // Two raw-value/unit overrides must remain distinct from the shared payload.
      ...(index === 0 ? { value: 1, unit: "raw-unit" } : {}),
      ...(index === 1 ? { value: 2, unit: "other-unit" } : {}),
    };
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  try {
    publishQueryProjectionSection(location, "metrics", "[]", database => {
      insertMetricPoints(database, points);
      assert.equal(database.prepare("SELECT count(*) AS count FROM query_metric_points").get()?.count, 1200);
      assert.equal(database.prepare("SELECT count(*) AS count FROM query_metric_payloads").get()?.count, 3);
      assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
    });
    const published = openQueryProjectionSection(location, "metrics");
    try {
      const plan = published.prepare(`
        EXPLAIN QUERY PLAN SELECT id, metric_point_json FROM query_metric_points
        JOIN query_metric_payloads USING (payload_id)
        WHERE biomarker_key = ? ORDER BY effective_date DESC, observed_at DESC, id ASC LIMIT 10
      `).all("biomarker:apob");
      assert.ok(plan.some(row => String(row.detail).includes("query_metric_points_biomarker_latest_idx")));
      assert.ok(plan.some(row => String(row.detail).includes("INTEGER PRIMARY KEY")));
    } finally {
      published.close();
    }
    assert.deepEqual(listStoredMetricPoints(location, { limit: null }), points);
    assert.deepEqual(listStoredMetricPoints(location, {
      biomarkerKey: "biomarker:apob", from: "2026-09-01", to: "2026-09-01", limit: 7,
    }), points.filter(point => point.biomarkerKey !== null).slice(0, 7));
    assert.deepEqual(listStoredMetricPoints(location, { from: "2026-09-02" }), []);
    const restored = currentQueryProjectionLocation(path.join(root, "restored"));
    await mkdir(path.dirname(queryProjectionSectionPath(restored, "metrics")), { recursive: true });
    await copyFile(queryProjectionSectionPath(location, "metrics"), queryProjectionSectionPath(restored, "metrics"));
    assert.deepEqual(listStoredMetricPoints(restored, { limit: null }), points);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failed publication preserves metric references byte-for-byte and a retry retires payloads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "murph-query-payload-replace-"));
  const location = currentQueryProjectionLocation(root);
  try {
    await initializeVault({ vaultRoot: root });
    await rebuildQueryProjection(root);
    const database = openSqliteRuntimeDatabase(queryProjectionSectionPath(location, "metrics"));
    try {
      withImmediateTransaction(database, () => insertMetricPoints(database, [metricPoint(0, null)]));
      // A later insertion must never overwrite a previous call's payload ID.
      const second = metricPoint(1, null);
      second.context = { fastingStatus: "fasting" };
      withImmediateTransaction(database, () => insertMetricPoints(database, [second]));
    } finally {
      database.close();
    }
    const before = listStoredMetricPoints(location, { limit: null });
    const previousBytes = await readFile(queryProjectionSectionPath(location, "metrics"));
    const insert = metricStore.insertMetricPoints;
    const failPublication = vi.spyOn(metricStore, "insertMetricPoints").mockImplementation((...args) => {
      insert(...args);
      throw new Error("synthetic publication failure");
    });
    try {
      await assert.rejects(rebuildQueryProjection(root), /synthetic publication failure/u);
    } finally {
      failPublication.mockRestore();
    }
    assert.deepEqual(await readFile(queryProjectionSectionPath(location, "metrics")), previousBytes);
    assert.deepEqual(listStoredMetricPoints(location, { limit: null }), before);
    await rebuildQueryProjection(root);
    assert.deepEqual(listStoredMetricPoints(location, { limit: null }), []);
    const replaced = openQueryProjectionSection(location, "metrics");
    try {
      assert.equal(replaced.prepare("SELECT count(*) AS count FROM query_metric_payloads").get()?.count, 0);
      assert.equal(replaced.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    } finally {
      replaced.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("cold ingest absence leaves the existing query database and freshness unchanged", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "murph-query-cold-ingests-"));
  try {
    await initializeVault({ vaultRoot: root });
    const shard = path.join(root, "ledger/integration-ingests/2020/2020-01.jsonl.br");
    await mkdir(path.dirname(shard), { recursive: true });
    await writeFile(shard, "synthetic compressed history");
    await addMeal({ vaultRoot: root, occurredAt: "2026-09-01T12:00:00Z", note: "Synthetic meal" });
    await rebuildQueryProjection(root);
    const manifest = await listCanonicalSourceManifest(root);
    const status = await getQueryProjectionStatus(root);
    const location = currentQueryProjectionLocation(root);
    const before = await Promise.all(QUERY_PROJECTION_SECTION_NAMES.map(section => readFile(queryProjectionSectionPath(location, section))));
    assert.equal(status.fresh, true);
    await rm(shard);
    assert.deepEqual(await listCanonicalSourceManifest(root), manifest);
    assert.deepEqual(await getQueryProjectionStatus(root), status);
    await listCanonicalEntitiesRuntime(root);
    assert.deepEqual(await Promise.all(QUERY_PROJECTION_SECTION_NAMES.map(section => readFile(queryProjectionSectionPath(location, section)))), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
