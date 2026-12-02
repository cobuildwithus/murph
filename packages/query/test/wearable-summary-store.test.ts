import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { test } from "vitest";

import { wearableProviderRowKey } from "../src/projection/provider-scope.ts";
import {
  currentQueryProjectionLocation,
  expectString,
  publishQueryProjectionSection,
  openQueryProjectionSection,
} from "../src/projection/schema.ts";
import {
  composePublicWearableSummaryBundleFromStoredRows,
} from "../src/projection/wearable-summary-compose.ts";
import {
  insertWearableSummaryRows,
  readDecodedWearableSummaryValue,
  readWearableSummaryRows,
  type QueryWearableSummaryKind,
} from "../src/projection/wearable-summary-store.ts";

test("bounded sleep reads decode only sleep rows in range while retaining source health", async () => {
  const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-wearable-summary-store-"));
  const location = currentQueryProjectionLocation(vaultRoot);

  try {
    publishQueryProjectionSection(location, "wearables", "[]", database => {
      const provider = "oura";
      const providerScopeKey = wearableProviderRowKey(provider);
      const row = (
        id: string,
        summaryKind: QueryWearableSummaryKind,
        summaryDate: string | null,
      ) => ({
        id,
        providerScopeJson: JSON.stringify([provider]),
        providerScopeKey,
        sortRank: 0,
        summaryDate,
        summaryJson: "{}",
        summaryKind,
      });

      insertWearableSummaryRows(database, [
        row("activity-in-range", "activity", "2026-07-02"),
        row("sleep-before-range", "sleep", "2026-06-01"),
        row("sleep-in-range", "sleep", "2026-07-02"),
        row("sleep-after-range", "sleep", "2026-08-01"),
        row("source-health-stale", "source_health", "2026-05-01"),
      ]);
    });

    const result = readWearableSummaryRows(location, {
      from: "2026-07-01",
      summaryKinds: ["sleep", "source_health"],
      to: "2026-07-03",
    });

    assert.deepEqual(result.rows.map((row) => row.id).sort(), [
      "sleep-in-range",
      "source-health-stale",
    ]);

    const readOnlyDatabase = openQueryProjectionSection(location, "wearables");
    try {
      const indexNames = readOnlyDatabase
        .prepare("PRAGMA index_list(query_wearable_summaries)")
        .all()
        .map((row) => expectString(row.name, "query_wearable_summaries index name"));
      assert.ok(indexNames.includes("query_wearable_summaries_kind_date_idx"));
    } finally {
      readOnlyDatabase.close();
    }
  } finally {
    await rm(vaultRoot, { force: true, recursive: true });
  }
});

test("mutating summaryJson before or after read invalidates cached decoded values and single-provider reads reject tampered activity evidence", async () => {
  const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-wearable-summary-store-cache-"));
  const location = currentQueryProjectionLocation(vaultRoot);

  try {
    const provider = "oura";
    const providerScopeKey = wearableProviderRowKey(provider);
    publishQueryProjectionSection(location, "wearables", "[]", database => {
      insertWearableSummaryRows(database, [
        {
          id: "sleep-before-read",
          providerScopeJson: JSON.stringify([provider]),
          providerScopeKey,
          sortRank: 0,
          summaryDate: "2026-07-02",
          summaryJson: JSON.stringify({ date: "2026-07-02", notes: ["initial"] }),
          summaryKind: "sleep",
        },
        {
          id: "sleep-after-read",
          providerScopeJson: JSON.stringify([provider]),
          providerScopeKey,
          sortRank: 1,
          summaryDate: "2026-07-03",
          summaryJson: JSON.stringify({ date: "2026-07-03", notes: ["initial"] }),
          summaryKind: "sleep",
        },
        {
          id: "activity-tampered",
          providerScopeJson: JSON.stringify([provider]),
          providerScopeKey,
          sortRank: 0,
          summaryDate: "2026-07-02",
          summaryJson: JSON.stringify({
            date: "2026-07-02",
            _murphActivityEvidence: {
              metricCandidates: [{ bad: true }],
              sessions: [],
            },
          }),
          summaryKind: "activity",
        },
      ]);
    });

    const sleepRows = readWearableSummaryRows(location, { summaryKinds: ["sleep"] });
    const firstRow = sleepRows.rows.find((row) => row.id === "sleep-before-read");
    const secondRow = sleepRows.rows.find((row) => row.id === "sleep-after-read");
    assert.ok(firstRow && secondRow);

    // Mutate before reading summaryJson: must not throw and must drop cached decoded value.
    assert.notEqual(readDecodedWearableSummaryValue(firstRow), undefined);
    firstRow.summaryJson = JSON.stringify({ date: "2026-07-02", notes: ["mutated-before-read"] });
    assert.equal(readDecodedWearableSummaryValue(firstRow), undefined);
    assert.equal(firstRow.summaryJson, JSON.stringify({ date: "2026-07-02", notes: ["mutated-before-read"] }));

    // Mutate after reading summaryJson: must still drop cached decoded value.
    assert.equal(secondRow.summaryJson, JSON.stringify({ date: "2026-07-03", notes: ["initial"] }));
    assert.notEqual(readDecodedWearableSummaryValue(secondRow), undefined);
    secondRow.summaryJson = JSON.stringify({ date: "2026-07-03", notes: ["mutated-after-read"] });
    assert.equal(readDecodedWearableSummaryValue(secondRow), undefined);
    assert.equal(secondRow.summaryJson, JSON.stringify({ date: "2026-07-03", notes: ["mutated-after-read"] }));

    // Single-provider reads must still fail closed on tampered activity evidence.
    const activityRows = readWearableSummaryRows(location, {
      from: "2026-07-02",
      summaryKinds: ["activity"],
      to: "2026-07-02",
    });
    assert.throws(
      () => composePublicWearableSummaryBundleFromStoredRows(activityRows, { from: "2026-07-02", to: "2026-07-02" }),
      /activity/iu,
    );
  } finally {
    await rm(vaultRoot, { force: true, recursive: true });
  }
});
