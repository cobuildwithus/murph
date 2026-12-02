import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import * as coreRuntime from "@murphai/core";
import {
  addMeal,
  createImporters,
  CsvSampleImportError,
  importCsvSamples,
  importDocument,
  parseDelimitedRows,
  prepareCsvSampleImport,
  profileCsvSampleFile,
} from "../src/index.ts";
import type { DocumentImportPayload, SampleImportPayload } from "../src/index.ts";
import { createCorePortSpy, createTempFile } from "./test-helpers.ts";

test.for([
  { label: "note", input: { note: "  citrus salad  " }, expected: { note: "citrus salad" } },
  { label: "ingredients", input: { ingredients: ["  fennel  "] }, expected: { ingredients: ["fennel"] } },
  { label: "micronutrients", input: { nutrition: { micros: { ironMg: 3 } } }, expected: { nutrition: { micros: { ironMg: 3 } } } },
  {
    label: "ingredients and nutrition",
    input: {
      source: "derived",
      ingredients: [" lentils ", "mint"],
      nutrition: { totals: { calories: 320, proteinGrams: 18 }, provenance: { source: "estimated" } },
    },
    expected: {
      source: "derived",
      ingredients: ["lentils", "mint"],
      nutrition: { totals: { calories: 320, proteinGrams: 18 }, provenance: { source: "estimated" } },
    },
  },
])("addMeal persists $label without creating media attachments", async ({ input, expected }, { onTestFinished }) => {
  const vaultRoot = await mkdtemp(join(tmpdir(), "murph-meal-import-"));
  onTestFinished(() => rm(vaultRoot, { recursive: true, force: true }));
  await coreRuntime.initializeVault({ vaultRoot });

  const meal = await addMeal<Awaited<ReturnType<typeof coreRuntime.addMeal>>>(
    { vaultRoot, ...input }, { corePort: coreRuntime },
  );
  const [record] = await coreRuntime.readJsonlRecords({ vaultRoot, relativePath: meal.eventPath });
  assert.partialDeepStrictEqual(record, { kind: "meal", mealId: meal.mealId, ...expected });
  assert.deepEqual(record?.attachments ?? [], []);
  assert.equal(meal.photo, null);
  assert.equal(meal.audio, null);
});

test("addMeal imports both media files and preserves their contents", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "murph-media-import-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const vaultRoot = join(root, "vault");
  const photoPath = join(root, "snack.jpg");
  const audioPath = join(root, "snack.m4a");
  await writeFile(photoPath, "image fixture");
  await writeFile(audioPath, "audio fixture");
  await coreRuntime.initializeVault({ vaultRoot });

  const meal = await addMeal<Awaited<ReturnType<typeof coreRuntime.addMeal>>>(
    { vaultRoot, photoPath, audioPath, note: "  pear  " }, { corePort: coreRuntime },
  );
  const [record] = await coreRuntime.readJsonlRecords({ vaultRoot, relativePath: meal.eventPath });
  assert.equal(record?.note, "pear");
  assert.ok(meal.photo);
  assert.ok(meal.audio);
  assert.equal(await readFile(join(vaultRoot, meal.photo.relativePath), "utf8"), "image fixture");
  assert.equal(await readFile(join(vaultRoot, meal.audio.relativePath), "utf8"), "audio fixture");
});

test("addMeal rejects requests without any supported meal content", async () => {
  const { corePort } = createCorePortSpy();

  await assert.rejects(
    () =>
      addMeal(
        {
        },
        { corePort },
      ),
    /photoPath, audioPath, note, ingredients, or nutrition/,
  );
});

test("importCsvSamples auto-imports multiple recognizable sample columns and normalizes suffixed values", async () => {
  const filePath = await createTempFile(
    "o2ring-multi.csv",
    [
      "Time,Oxygen Level,Pulse Rate,Steps",
      '00:55:47 Apr 17 2026,88%,75 bpm,"1,234"',
      '00:55:48 Apr 17 2026,89%,74 bpm,"1,235"',
      "09:16:00 Apr 17 2026,--,--,--",
    ].join("\n"),
  );
  const { calls, corePort } = createCorePortSpy();

  const result = await importCsvSamples(
    {
      filePath,
    },
    { corePort },
  );

  assert.equal(calls.samples.length, 3);
  assert.deepEqual(calls.samples.map((payload) => payload.stream), [
    "spo2",
    "heart_rate",
    "steps",
  ]);
  assert.equal(calls.samples[0]?.samples[0]?.value, 88);
  assert.equal(calls.samples[1]?.samples[0]?.value, 75);
  assert.equal(calls.samples[2]?.samples[0]?.value, 1234);
  assert.equal(result.importedCount, 6);
  assert.equal(result.skippedCount, 3);
  assert.deepEqual(
    result.imports.map((entry) => ({
      stream: entry.stream,
      skippedCount: entry.skippedCount,
      transformId: entry.transformId,
    })),
    [
      { stream: "spo2", skippedCount: 1, transformId: "xfm_spy" },
      { stream: "heart_rate", skippedCount: 1, transformId: "xfm_spy" },
      { stream: "steps", skippedCount: 1, transformId: "xfm_spy" },
    ],
  );
});

test("importCsvSamples validates every planned stream before its first write", async () => {
  const filePath = await createTempFile(
    "multi-stream-invalid.csv",
    "timestamp,spo2,heart_rate\n2026-03-11T08:00:00Z,97,-17\n",
  );
  const validated: string[] = [];
  const written: string[] = [];
  const corePort = {
    async validateSampleImport(payload: SampleImportPayload) {
      validated.push(payload.stream);
      if (payload.stream === "heart_rate") {
        throw new coreRuntime.VaultError(
          "SAMPLE_INVALID",
          "Sample 1 contains an invalid value field.",
          {
            sampleField: "value",
            sampleIndex: 0,
          },
        );
      }
    },
    async importSamples(payload: SampleImportPayload) {
      written.push(payload.stream);
    },
  };

  await assert.rejects(
    () => importCsvSamples({ filePath }, { corePort }),
    (error) => {
      assert.ok(error instanceof CsvSampleImportError);
      assert.deepEqual(error.failure, {
        code: "invalid_sample",
        importIndex: 1,
        sampleField: "value",
        stream: "heart_rate",
      });
      return true;
    },
  );

  assert.deepEqual(validated, ["spo2", "heart_rate"]);
  assert.deepEqual(written, []);
});

test("profileCsvSampleFile exposes a non-mutating CSV plan with source hints and optional summaries", async () => {
  const filePath = await createTempFile(
    "O2Ring-export.csv",
    [
      "Time,Oxygen Level,Pulse Rate,Motion",
      "00:55:47 Apr 17 2026,96%,75 bpm,0",
      "00:55:48 Apr 17 2026,89%,74 bpm,0",
      "00:55:49 Apr 17 2026,97%,73 bpm,0",
      "   ,   ,   ,   ",
    ].join("\n"),
  );
  const profile = await profileCsvSampleFile({
    filePath,
    includeSummary: true,
    summaryProfile: "oxygen-night",
  });

  assert.equal(profile.file.kind, "csv");
  assert.equal(profile.file.fileName, "O2Ring-export.csv");
  assert.equal(profile.file.blankRowCount, 1);
  assert.equal(profile.time.timestampColumn, "Time");
  assert.equal(profile.sourceHints[0]?.id, "wellue-o2ring-csv");
  assert.deepEqual(
    profile.columns
      .filter((column) => column.role === "sample_value")
      .map((column) => [column.name, column.stream]),
    [
      ["Oxygen Level", "spo2"],
      ["Pulse Rate", "heart_rate"],
    ],
  );
  assert.equal(profile.series.find((entry) => entry.stream === "spo2")?.importableCount, 3);
  assert.equal(profile.summaries?.find((entry) => entry.stream === "spo2")?.thresholds[1]?.below, 90);
  assert.deepEqual(profile.summaries?.find((entry) => entry.stream === "spo2")?.thresholds.map((entry) => entry.below), [92, 90, 88]);
});

test("addMeal keeps canonical vaultRoot and ignores the removed vault alias", async () => {
  const photoPath = await createTempFile("breakfast.jpg", "image-placeholder");
  const photoDirectory = await mkdtemp(join(tmpdir(), "murph-importers-photo-"));
  const { calls, corePort } = createCorePortSpy();

  await addMeal(
    {
      photoPath,
      vault: "fixture-vault",
      note: "  oatmeal  ",
    },
    { corePort },
  );

  const [mealPayload] = calls.meals;
  assert.ok(mealPayload);
  assert.equal(mealPayload.vaultRoot, undefined);
  assert.equal(mealPayload.audioPath, undefined);
  assert.equal(mealPayload.note, "oatmeal");

  await assert.rejects(
    () =>
      addMeal(
        {
          photoPath: photoDirectory,
        },
        { corePort },
      ),
    /photoPath must point to a file/,
  );
});

test("importCsvSamples ignores the removed vault alias and still handles escaped quotes and CRLF rows", async () => {
  const filePath = await createTempFile(
    "sleep.csv",
    [
      "timestamp,bpm,context\r",
      '2026-03-11T08:00:00Z,72,"watch ""alpha"""\r',
      "2026-03-11T08:05:00Z,75,resting\r",
      "",
    ].join("\n"),
  );
  const { calls, corePort } = createCorePortSpy();

  await importCsvSamples(
    {
      filePath,
      vault: "fixture-vault",
      stream: "heart_rate",
      tsColumn: "timestamp",
      valueColumn: "bpm",
      unit: "bpm",
      delimiter: ",",
    },
    { corePort },
  );

  const [samplePayload] = calls.samples;
  assert.ok(samplePayload);
  assert.equal(samplePayload.vaultRoot, undefined);
  assert.equal(samplePayload.samples.length, 2);

  const escapedRows = parseDelimitedRows(
    'timestamp,bpm,context\r\n2026-03-11T08:00:00Z,72,"watch ""alpha"""',
    ",",
  );
  assert.deepEqual(escapedRows[1], [
    "2026-03-11T08:00:00Z",
    "72",
    'watch "alpha"',
  ]);
});

test("importCsvSamples rejects blank sample rows and unterminated quoted fields", async () => {
  const blankRowsPath = await createTempFile(
    "blank.csv",
    ["timestamp,bpm", "", "   ,   ", ""].join("\n"),
  );
  const brokenQuotesPath = await createTempFile(
    "broken.csv",
    ['timestamp,bpm', '"2026-03-11T08:00:00Z,72'].join("\n"),
  );
  const { corePort } = createCorePortSpy();

  await assert.rejects(
    () =>
      importCsvSamples(
        {
          filePath: blankRowsPath,
          stream: "heart_rate",
          tsColumn: "timestamp",
          valueColumn: "bpm",
          unit: "bpm",
        },
        { corePort },
      ),
    (error) => {
      assert.ok(error instanceof CsvSampleImportError);
      assert.deepEqual(error.failure, {
        code: "no_importable_rows",
        importIndexes: [0],
      });
      return true;
    },
  );

  await assert.throws(
    () => parseDelimitedRows('timestamp,bpm\n"2026-03-11T08:00:00Z,72', ","),
    /unterminated quoted field/,
  );

  await assert.rejects(
    () =>
      importCsvSamples(
        {
          filePath: brokenQuotesPath,
          stream: "heart_rate",
          tsColumn: "timestamp",
          valueColumn: "bpm",
          unit: "bpm",
        },
        { corePort },
      ),
    /unterminated quoted field/,
  );
});

test("sample CSV repair errors expose fixed value-free guidance without cell values", async () => {
  const invalidRowsPath = await createTempFile(
    "invalid-sample-rows.csv",
    "timestamp,bpm\nprivate-timestamp-cell,private-value-cell\n",
  );
  const privateTimestampHeader = "private_time_header";
  const privateMetricHeader = "private_metric_header";
  const privateHeaderPath = await createTempFile(
    "private-sample-inference.csv",
    `${privateTimestampHeader},${privateMetricHeader}\nprivate-cell,62\n`,
  );
  const customValueHeader = "custom_private_metric";
  const customValuePath = await createTempFile(
    "custom-value-inference.csv",
    `timestamp,${customValueHeader}\n2043-02-01T00:00:00Z,72\n`,
  );
  const headerlessTimestamp = "2042-11-19T12:34:56Z";
  const headerlessValue = "791337";
  const headerlessPath = await createTempFile(
    "headerless-samples.csv",
    `${headerlessTimestamp},${headerlessValue}\n2042-11-19T12:35:56Z,791338\n`,
  );
  const preamble = "private-preamble-sentinel";
  const preambleHeaderA = "preamble_time_column";
  const preambleHeaderB = "preamble_metric_column";
  const preamblePath = await createTempFile(
    "preamble-samples.csv",
    `${preamble}\n${preambleHeaderA},${preambleHeaderB}\nprivate-preamble-cell,72\n`,
  );
  const wrongDelimiterTimestamp = "2043-01-17T03:02:01Z";
  const wrongDelimiterValue = "881199";
  const wrongDelimiterHeader = "time_flag;bpm_flag";
  const wrongDelimiterPath = await createTempFile(
    "wrong-delimiter-samples.csv",
    `${wrongDelimiterHeader}\n${wrongDelimiterTimestamp};${wrongDelimiterValue}\n`,
  );
  const longHeader = `metric_${"x".repeat(200)}`;
  const longHeaderPath = await createTempFile(
    "long-header-samples.csv",
    `timestamp,${longHeader}\n2043-02-01T00:00:00Z,72\n`,
  );
  const wideHeaders = Array.from({ length: 24 }, (_, index) =>
    `metric_${String(index + 1).padStart(2, "0")}`
  );
  const wideHeaderPath = await createTempFile(
    "wide-header-samples.csv",
    `timestamp,${wideHeaders.join(",")}\n2043-02-01T00:00:00Z,${wideHeaders.map(() => "72").join(",")}\n`,
  );
  const { corePort } = createCorePortSpy();
  async function readRepairError(filePath: string): Promise<CsvSampleImportError> {
    try {
      await prepareCsvSampleImport({ filePath });
      assert.fail("Expected sample CSV inference to fail.");
    } catch (error) {
      assert.ok(error instanceof CsvSampleImportError);
      return error;
    }
  }

  function assertValueFreeFailure(
    error: CsvSampleImportError,
    input: {
      code: "timestamp_column_inference_failed" | "value_column_inference_failed";
      sentinels: readonly string[];
    },
  ): void {
    assert.equal(error.code, input.code);
    assert.deepEqual(error.failure, { code: input.code });
    const serialized = JSON.stringify(error);
    for (const sentinel of input.sentinels) {
      assert.equal(serialized.includes(sentinel), false);
    }
  }

  await assert.rejects(
    () => importCsvSamples({ filePath: invalidRowsPath }, { corePort }),
    (error) => {
      assert.ok(error instanceof CsvSampleImportError);
      assert.equal(error.code, "no_importable_rows");
      assert.deepEqual(error.failure, {
        code: "no_importable_rows",
        importIndexes: [0],
      });
      assert.equal(JSON.stringify(error).includes("private-timestamp-cell"), false);
      assert.equal(JSON.stringify(error).includes("private-value-cell"), false);
      return true;
    },
  );

  assertValueFreeFailure(await readRepairError(privateHeaderPath), {
    code: "timestamp_column_inference_failed",
    sentinels: [privateTimestampHeader, privateMetricHeader, "private-cell"],
  });

  assertValueFreeFailure(await readRepairError(customValuePath), {
    code: "value_column_inference_failed",
    sentinels: [customValueHeader],
  });

  const headerless = await readRepairError(headerlessPath);
  assertValueFreeFailure(headerless, {
    code: "timestamp_column_inference_failed",
    sentinels: [headerlessTimestamp, headerlessValue],
  });

  assertValueFreeFailure(await readRepairError(preamblePath), {
    code: "timestamp_column_inference_failed",
    sentinels: [preamble, preambleHeaderA, preambleHeaderB, "private-preamble-cell"],
  });

  const wrongDelimiter = await readRepairError(wrongDelimiterPath);
  assertValueFreeFailure(wrongDelimiter, {
    code: "timestamp_column_inference_failed",
    sentinels: [wrongDelimiterHeader, wrongDelimiterTimestamp, wrongDelimiterValue],
  });

  const longHeaderError = await readRepairError(longHeaderPath);
  assertValueFreeFailure(longHeaderError, {
    code: "value_column_inference_failed",
    sentinels: [longHeader, longHeader.slice(0, 24)],
  });

  const wideHeaderError = await readRepairError(wideHeaderPath);
  assertValueFreeFailure(wideHeaderError, {
    code: "value_column_inference_failed",
    sentinels: wideHeaders,
  });
  assert.ok(JSON.stringify(wideHeaderError).length < 1_000);
});

test("importDocument accepts a narrow core port with only the called export", async () => {
  const filePath = await createTempFile("visit-note.txt", "note");

  const result = await importDocument<string>(
    { filePath },
    {
      corePort: {
        async importDocument(payload: DocumentImportPayload) {
          return payload.title;
        },
      },
    },
  );

  assert.equal(result, "visit-note.txt");
});

test("prepareCsvSampleImport skips blank rows and omits empty metadata columns", async () => {
  const vaultRoot = await mkdtemp(join(tmpdir(), "murph-vault-"));
  await coreRuntime.initializeVault({ vaultRoot });
  const filePath = await createTempFile(
    "glucose.csv",
    [
      "recorded,value",
      "",
      "2026-03-11T08:00:00Z,92",
      "",
      "2026-03-11T09:00:00Z,95",
      "",
    ].join("\n"),
  );

  const plan = await prepareCsvSampleImport({
    filePath,
    vaultRoot,
    vault: "/tmp/example-vault",
    stream: "glucose",
    tsColumn: "recorded",
    valueColumn: "value",
    unit: "mg_dL",
    delimiter: ",",
  });

  const [payload] = plan.imports;

  assert.ok(payload);
  assert.equal(plan.vaultRoot, vaultRoot);
  assert.equal(plan.tsColumn, "recorded");
  assert.equal(plan.metadataColumns, undefined);
  assert.equal(payload.payload.importConfig.metadataColumns, undefined);
  assert.equal(payload.importedCount, 2);
  assert.equal(payload.payload.batchProvenance?.sourceFileName, "glucose.csv");
  assert.equal(payload.payload.batchProvenance?.importConfig?.valueColumn, "value");
  assert.equal(payload.payload.batchProvenance?.rowCount, 2);
  assert.equal(payload.payload.batchProvenance?.skippedCount, 0);
  assert.deepEqual(payload.payload.batchProvenance?.skipReasons, []);
  assert.equal(payload.payload.samples[0]?.recordedAt, "2026-03-11T08:00:00.000Z");
  assert.equal(payload.payload.samples[1]?.value, 95);
});

test("prepareCsvSampleImport infers SpO2 imports from O2Ring-style CSV rows and skips placeholder values", async () => {
  const vaultRoot = await mkdtemp(join(tmpdir(), "murph-vault-"));
  await coreRuntime.initializeVault({ vaultRoot });
  await coreRuntime.updateVaultSummary({
    vaultRoot,
    timezone: "Asia/Kuala_Lumpur",
  });

  const filePath = await createTempFile(
    "o2ring.csv",
    [
      "Time,Oxygen Level,Pulse Rate,Motion",
      "00:55:47 Apr 17 2026,88,75,0",
      "00:55:48 Apr 17 2026,89,74,0",
      "09:16:00 Apr 17 2026,--,--,0",
    ].join("\n"),
  );

  const plan = await prepareCsvSampleImport({
    filePath,
    vaultRoot,
    stream: "SpO2",
    metadataColumns: ["Motion"],
  });

  const [payload] = plan.imports;

  assert.ok(payload);
  assert.equal(payload.stream, "spo2");
  assert.equal(payload.unit, "%");
  assert.equal(plan.tsColumn, "Time");
  assert.equal(payload.valueColumn, "Oxygen Level");
  assert.deepEqual(payload.payload.importConfig.metadataColumns, ["Motion"]);
  assert.equal(payload.importedCount, 2);
  assert.equal(payload.payload.samples[0]?.recordedAt, "2026-04-16T16:55:47.000Z");
  assert.equal(payload.payload.samples[0]?.value, 88);
  assert.equal(payload.payload.batchProvenance?.rowCount, 3);
  assert.equal(payload.payload.batchProvenance?.skippedCount, 1);
  assert.deepEqual(payload.payload.batchProvenance?.skipReasons, [
    { reason: "non-numeric value", count: 1 },
  ]);
});

test("prepareCsvSampleImport only treats comma numeric separators as thousands grouping", async () => {
  const filePath = await createTempFile(
    "comma-numbers.csv",
    [
      "timestamp,bpm",
      '2026-03-11T08:00:00Z,"1,234"',
      '2026-03-11T08:05:00Z,"1,23"',
    ].join("\n"),
  );

  const plan = await prepareCsvSampleImport({
    filePath,
    stream: "heart_rate",
    tsColumn: "timestamp",
    valueColumn: "bpm",
    unit: "bpm",
  });
  const [payload] = plan.imports;

  assert.ok(payload);
  assert.equal(payload.importedCount, 1);
  assert.equal(payload.skippedCount, 1);
  assert.equal(payload.payload.samples[0]?.value, 1234);
  assert.deepEqual(payload.payload.batchProvenance?.skipReasons, [
    { reason: "non-numeric value", count: 1 },
  ]);
});

test("prepareCsvSampleImport infers the stream from valueColumn when no stream is provided", async () => {
  const filePath = await createTempFile(
    "pulse-rate.csv",
    [
      "Time,Pulse Rate,Device",
      "00:55:47 Apr 17 2026,75,watch",
      "00:55:48 Apr 17 2026,74,watch",
    ].join("\n"),
  );

  const plan = await prepareCsvSampleImport({
    filePath,
    valueColumn: "Pulse Rate",
    metadataColumns: ["Device"],
  });

  const [payload] = plan.imports;

  assert.ok(payload);
  assert.equal(plan.timeZone, "UTC");
  assert.equal(plan.tsColumn, "Time");
  assert.equal(payload.stream, "heart_rate");
  assert.equal(payload.unit, "bpm");
  assert.equal(payload.valueColumn, "Pulse Rate");
  assert.equal(payload.importedCount, 2);
  assert.equal(payload.payload.importConfig.valueColumn, "Pulse Rate");
  assert.equal(payload.payload.samples[0]?.recordedAt, "2026-04-17T00:55:47.000Z");
  assert.equal(payload.payload.batchProvenance?.rowCount, 2);
  assert.equal(payload.payload.batchProvenance?.skippedCount, 0);
});

test("prepareCsvSampleImport rejects header-only files", async () => {
  const filePath = await createTempFile("header-only.csv", "recorded,value\n");

  await assert.rejects(
    () =>
      prepareCsvSampleImport({
        filePath,
        stream: "heart_rate",
        tsColumn: "recorded",
        valueColumn: "value",
        unit: "bpm",
        delimiter: ",",
      }),
    /header row and at least one data row/,
  );
});

test("parseDelimitedRows rejects malformed delimiters and unterminated quoted fields", () => {
  assert.throws(
    () => parseDelimitedRows("a|b\n1|2\n", "||"),
    /single character/,
  );
  assert.throws(
    () => parseDelimitedRows('a,b\n1,"two\n', ","),
    /unterminated quoted field/,
  );
});

test("the default assessment importer persists the source filename and normalized metadata", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "murph-assessment-import-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const vaultRoot = join(root, "vault");
  const filePath = join(root, "mobility.json");
  await coreRuntime.initializeVault({ vaultRoot });
  await writeFile(filePath, JSON.stringify({ flexibility: 4 }));

  await createImporters().importAssessmentResponse({
    filePath: `  ${filePath}  `, vaultRoot: `  ${vaultRoot}  `, source: "  manual  ", extra: "ignored",
  });
  const responses = await coreRuntime.listAssessmentResponses({ vaultRoot });
  assert.equal(responses.length, 1);
  assert.partialDeepStrictEqual(responses[0], { title: "mobility.json", source: "manual", responses: { flexibility: 4 } });
});

test("importDocument with the real core runtime writes an immutable raw manifest sidecar", async () => {
  const vaultRoot = await mkdtemp(join(tmpdir(), "murph-vault-"));
  const filePath = await createTempFile("labs.pdf", "pdf-placeholder");

  await coreRuntime.initializeVault({ vaultRoot });

  const result = await importDocument<Awaited<ReturnType<typeof coreRuntime.importDocument>>>(
    {
      filePath,
      vaultRoot,
      note: "  baseline import  ",
    },
    { corePort: coreRuntime },
  );

  const [record] = await coreRuntime.readJsonlRecords({ vaultRoot, relativePath: result.eventPath });
  assert.partialDeepStrictEqual(record, { documentId: result.documentId, title: "labs.pdf", note: "baseline import" });
  assert.match(
    result.manifestPath,
    new RegExp(String.raw`^raw/documents/.+/manifest\.${result.documentId}\.[^/]+\.json$`, "u"),
  );

  const manifest = JSON.parse(
    await readFile(join(vaultRoot, result.manifestPath), "utf8"),
  ) as {
    importKind: string;
    importId: string;
    artifacts: Array<{
      relativePath: string;
      sha256: string;
    }>;
  };

  assert.equal(manifest.importKind, "document");
  assert.equal(manifest.importId, result.documentId);
  assert.equal(manifest.artifacts[0]?.relativePath, result.raw.relativePath);
  assert.match(String(manifest.artifacts[0]?.sha256), /^[a-f0-9]{64}$/u);
});

test("importCsvSamples with the real core runtime writes a batch manifest with row provenance", async () => {
  const vaultRoot = await mkdtemp(join(tmpdir(), "murph-vault-"));
  const filePath = await createTempFile(
    "heart-rate.csv",
    [
      "timestamp,bpm,device,context",
      "2026-03-11T08:00:00Z,72,watch,resting",
      "2026-03-11T09:05:00+01:00,75,watch,\"hill, trail\"",
    ].join("\n"),
  );

  await coreRuntime.initializeVault({ vaultRoot });

  const result = await importCsvSamples(
    {
      filePath,
      vaultRoot,
      stream: "heart_rate",
      source: "device",
      tsColumn: "timestamp",
      valueColumn: "bpm",
      unit: "bpm",
      delimiter: ",",
      metadataColumns: ["device", "context"],
    },
    { corePort: coreRuntime },
  );

  assert.equal(result.importedCount, 2);
  assert.equal(result.lookupIds.length, 2);
  assert.equal(result.imports.length, 1);
  assert.match(String(result.imports[0]?.transformId), /^xfm_/u);
  assert.match(
    String(result.imports[0]?.manifestPath),
    new RegExp(
      String.raw`^raw/samples/heart_rate/.+/manifest\.${String(result.imports[0]?.transformId)}\.[^/]+\.json$`,
      "u",
    ),
  );

  const ledgerFile = result.imports[0]?.ledgerFiles[0];
  assert.ok(ledgerFile);
  const records = await coreRuntime.readJsonlRecords({ vaultRoot, relativePath: ledgerFile });
  assert.equal(records.length, 2);
  assert.partialDeepStrictEqual(records[1], {
    recordedAt: "2026-03-11T08:05:00.000Z", stream: "heart_rate", value: 75, unit: "bpm", source: "device",
  });
  const manifest = JSON.parse(
    await readFile(join(vaultRoot, result.imports[0]?.manifestPath ?? ""), "utf8"),
  ) as {
    importKind: string;
    provenance: {
      sourceFileName: string;
      importedCount: number;
      rowCount: number;
      skippedCount: number;
      skipReasons: Array<{ reason: string; count: number }>;
      importConfig: {
        metadataColumns?: string[];
      };
    };
  };

  assert.equal(manifest.importKind, "sample_batch");
  assert.equal(manifest.provenance.sourceFileName, "heart-rate.csv");
  assert.equal(manifest.provenance.importedCount, 2);
  assert.equal(manifest.provenance.rowCount, 2);
  assert.equal(manifest.provenance.skippedCount, 0);
  assert.deepEqual(manifest.provenance.skipReasons, []);
  assert.deepEqual(manifest.provenance.importConfig.metadataColumns, [
    "device",
    "context",
  ]);
});

test("CSV reports explicit sample units that disagree with the ledger unit", async () => {
  const filePath = await createTempFile("measurements.csv", [
    "timestamp,glucose,temperature",
    "2026-05-08T08:00:00Z,5 mmol/L,97 F",
    "2026-05-09T08:00:00Z,94 mg/dL,36 C",
  ].join("\n"));
  const plan = await prepareCsvSampleImport({ filePath, timeZone: "UTC" });
  assert.deepEqual(plan.imports.map(entry => entry.payload.samples.map(sample => sample.value)), [[94], [36]]);
  for (const entry of plan.imports) assert.deepEqual(entry.skipReasons, [{ reason: "unit mismatch", count: 1 }]);

  const fahrenheit = await prepareCsvSampleImport({
    filePath, stream: "temperature", valueColumn: "temperature", tsColumn: "timestamp", unit: "°F", timeZone: "UTC",
  });
  assert.deepEqual(fahrenheit.imports[0]!.payload.samples.map(sample => sample.value), [97]);
});
