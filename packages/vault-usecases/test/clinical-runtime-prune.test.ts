import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  hashClinicalFhirBaseUrl,
  hashClinicalFhirPatientId,
  type ClinicalDocumentAttachment,
  type ClinicalFhirRetrievalSlice,
} from "@murphai/clinical-records";
import { CLINICAL_RECEIPT_PROTOCOL } from "@murphai/clinical-records/retrieval-limits";
import { initializeVault, validateVault } from "@murphai/core";

import { minimizeClinicalDocumentImages } from "../src/clinical-document-storage.ts";

import {
  CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY,
  applyClinicalEnrichmentProposals,
  clinicalDocumentTextWindowCacheShas,
  clinicalExtractionCacheDirectoryKey,
  enqueueClinicalEnrichment,
  persistClinicalEnrichmentProposals,
  readNextClinicalEnrichment,
} from "../src/clinical-enrichment.ts";
import {
  ClinicalDuplicateCleanupYieldedError,
  classifyClinicalRawRetirement,
  pruneClinicalDuplicateCleanupRuntime,
  retireClinicalRawBatches,
  withClinicalDuplicateCleanupLocks,
} from "../src/clinical-duplicate-cleanup.ts";
import {
  checkRepeatedClinicalPage,
  importAppleHealthClinicalBatch,
  importClinicalFhirSnapshot,
  type ClinicalFhirSnapshotImportInput,
} from "../src/clinical-records.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempVault(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  await initializeVault({ vaultRoot: dir, timezone: "UTC", createdAt: "2020-01-01T00:00:00.000Z" });
  return dir;
}

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const exists = (p: string) => access(p).then(() => true, () => false);

const CONNECTION_ID = "conn_runtime_prune_1";
const BASE_URL_HASH = hashClinicalFhirBaseUrl("https://synthetic-prune-ehr.example.test/r4");
const PATIENT_HASH = hashClinicalFhirPatientId("synthetic-prune-patient");
const DOC_DATE = "2026-06-01T09:00:00.000Z";

const WHOLE_DOC_SLICE: ClinicalFhirRetrievalSlice = {
  queryScopeId: "document-references-notes",
  sliceId: "whole",
  resourceType: "DocumentReference",
  coverage: "whole-family",
  queryFingerprint: sha256("epic-fhir-r4:DocumentReference:search:patient:category=clinical-note:v1"),
};

const WINDOWED_DOC_SLICE: ClinicalFhirRetrievalSlice = {
  queryScopeId: "document-references-notes",
  sliceId: "daily-2026-12-07",
  resourceType: "DocumentReference",
  coverage: "bounded-window",
  from: "2026-12-06T00:00:00.000Z",
  to: "2026-12-07T00:00:00.000Z",
  queryFingerprint: sha256("epic-fhir-r4:DocumentReference:search:patient:category=clinical-note:daily:v1"),
};

function makeDocBundle(docId = "doc-prune-1", lastUpdated = "2026-06-01T10:00:00.000Z", date = DOC_DATE): string {
  return JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    id: `bundle-${docId}`,
    meta: { lastUpdated: "2026-12-01T00:00:00.000Z" },
    link: [{ relation: "self", url: "https://synthetic-prune-ehr.example.test/r4/DocumentReference" }],
    total: 1,
    entry: [
      {
        fullUrl: `urn:uuid:00000000-0000-4000-8000-000000000001`,
        resource: {
          resourceType: "DocumentReference",
          id: docId,
          status: "current",
          meta: { lastUpdated },
          date,
          subject: { reference: "Patient/synthetic-prune-patient" },
          content: [{ attachment: { contentType: "text/html", url: `Binary/${docId}` } }],
        },
      },
    ],
  });
}

async function importDocBatch(params: {
  vaultRoot: string;
  connectionId?: string;
  runId: string;
  generation: number;
  fetchedAt: string;
  html: string;
  slice?: ClinicalFhirRetrievalSlice;
  rememberPageIndex?: number;
  docId?: string;
  date?: string;
  lastUpdated?: string;
  bound?: boolean;
}) {
  const slice = params.slice ?? WHOLE_DOC_SLICE;
  const content = makeDocBundle(params.docId ?? "doc-prune-1", params.lastUpdated ?? "2026-06-01T10:00:00.000Z", params.date ?? DOC_DATE);
  const bytes = Buffer.from(params.html, "utf8");
  const fileSha = sha256(bytes);
  const relPath = `attachments/${fileSha}.bin`;
  const att: ClinicalDocumentAttachment = {
    parentPageSha256: sha256(content),
    resourceType: "DocumentReference",
    resourceId: params.docId ?? "doc-prune-1",
    attachmentIndex: 0,
    status: "downloaded",
    relativePath: relPath,
    mediaType: "text/html",
    sha256: fileSha,
    byteLength: bytes.length,
  };
  const input: ClinicalFhirSnapshotImportInput = {
    vaultRoot: params.vaultRoot,
    connectionId: params.connectionId ?? CONNECTION_ID,
    retrievalJobId: `${params.runId}-batch-0`,
    retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
    ...(params.bound === false ? {} : { evidenceRepresentation: "original-json-v1" as const }),
    sourceSystem: "epic-fhir",
    fhirBaseUrlHash: BASE_URL_HASH,
    patientIdHash: PATIENT_HASH,
    fetchedAt: params.fetchedAt,
    generation: params.generation,
    requestedScopes: ["patient/DocumentReference.read", "offline_access"],
    grantedScopes: ["patient/DocumentReference.read", "offline_access"],
    retrievalSlices: [slice],
    completedRetrievalSlices: [],
    batch: { runId: params.runId, index: 0 },
    pages: [{ queryScopeId: slice.queryScopeId, sliceId: slice.sliceId, resourceType: "DocumentReference", content }],
    documentAttachments: [att],
    attachments: [{ relativePath: relPath, contentBase64: bytes.toString("base64") }],
    assertCurrent: async () => {},
  };
  const result = await importClinicalFhirSnapshot(input, params.rememberPageIndex);
  return { result, input, att, bytes, fileSha };
}

async function writeCacheEntry(vaultRoot: string, dirKey: string, page = 1): Promise<string> {
  const dir = path.join(
    vaultRoot,
    ".runtime/operations/clinical-records/enrichment",
    CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY,
    dirKey,
  );
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${page}.json`);
  await writeFile(filePath, JSON.stringify({
    page,
    totalPages: 1,
    outputs: {
      labs: { facts: [], holds: [] },
      measurements: { facts: [], holds: [] },
      history: { facts: [], holds: [] },
    },
  }));
  return filePath;
}

async function writeTerminalJobFile(vaultRoot: string, manifestPath: string, manifestSha256: string, status: "complete" | "blocked" | "pending" = "complete"): Promise<string> {
  const enrDir = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment");
  await mkdir(enrDir, { recursive: true });
  const jobPath = path.join(enrDir, `${manifestSha256}.json`);
  await writeFile(jobPath, JSON.stringify({
    schema: "murph.clinical-enrichment.v3",
    jobId: manifestSha256,
    root: { manifestPath, sha256: manifestSha256 },
    attachmentIndex: 1,
    page: 1,
    status,
    counts: { created: 0, existing: 0, held: 0, pages: 1, documents: 1 },
    holdReasons: [],
  }));
  return jobPath;
}

async function driveEnrichment(vaultRoot: string, jobId: string) {
  const emptyOutput = { status: "complete" as const, records: [] };
  for (let step = 0; step < 30; step++) {
    const next = await readNextClinicalEnrichment({ vaultRoot, jobId });
    if (!next) break;
    if (next.status === "extract") {
      await persistClinicalEnrichmentProposals({
        vaultRoot,
        jobId,
        sourceSha256: next.source.sha256,
        page: next.page,
        totalPages: 1,
        outputs: {
          labs: emptyOutput,
          measurements: {
            status: "complete",
            records: [{
              dateBasis: "document",
              dateEvidence: DOC_DATE,
              payload: {
                kind: "measurement",
                occurredAt: DOC_DATE,
                title: "Synthetic heart rate",
                note: null,
                measurements: [{ metric: "heart-rate", value: 72, unit: "bpm" }],
              },
            }],
          },
          history: emptyOutput,
        },
      });
    } else if (next.status === "apply") {
      await applyClinicalEnrichmentProposals({ vaultRoot, jobId });
    } else if (next.status === "advance") {
      continue;
    } else {
      break;
    }
  }
  // Compact terminal job out of pending.json.
  expect(await readNextClinicalEnrichment({ vaultRoot })).toBeNull();
}

describe("pruneClinicalDuplicateCleanupRuntime", () => {
  it("prunes dead bounded-window repeat-evidence files and entries while preserving non-windowed and mismatched entries", async () => {
    const vaultRoot = await makeTempVault("murph-rt-prune-repeat-");
    const whole = await importDocBatch({
      vaultRoot,
      runId: "run_whole_1",
      generation: 1,
      fetchedAt: "2026-12-06T01:00:00.000Z",
      html: "<html><body><p>Synthetic note whole.</p></body></html>",
      slice: WHOLE_DOC_SLICE,
      rememberPageIndex: 0,
    });
    const windowed = await importDocBatch({
      vaultRoot,
      runId: "run_windowed_1",
      generation: 2,
      fetchedAt: "2026-12-07T01:00:00.000Z",
      html: "<html><body><p>Synthetic note windowed.</p></body></html>",
      slice: WINDOWED_DOC_SLICE,
      docId: "doc-prune-windowed",
    });

    const repDir = path.join(vaultRoot, ".runtime/operations/clinical-records/repeat-evidence");
    const deadOnlyFile = path.join(repDir, `${sha256("dead-only")}.json`);
    const mixedFile = path.join(repDir, `${sha256("mixed")}.json`);
    const badShaFile = path.join(repDir, `${sha256("bad-sha")}.json`);

    await writeFile(deadOnlyFile, JSON.stringify({
      schema: "murph.clinical-repeat-evidence.v1",
      pages: [{ manifestPath: windowed.result.manifestPath, sha256: windowed.result.manifestSha256, generation: 2 }],
    }));
    await writeFile(mixedFile, JSON.stringify({
      schema: "murph.clinical-repeat-evidence.v1",
      pages: [
        { manifestPath: windowed.result.manifestPath, sha256: windowed.result.manifestSha256, generation: 2 },
        { manifestPath: whole.result.manifestPath, sha256: whole.result.manifestSha256, generation: 1 },
        { manifestPath: windowed.result.manifestPath, sha256: windowed.result.manifestSha256, generation: 2 },
      ],
    }));
    // Tampered sha256 fails closed -> stays preserved.
    await writeFile(badShaFile, JSON.stringify({
      schema: "murph.clinical-repeat-evidence.v1",
      pages: [{ manifestPath: windowed.result.manifestPath, sha256: sha256("wrong-digest"), generation: 2 }],
    }));

    const pruned = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(pruned.unreadableRuntimeState).toBe(false);
    expect(pruned.prunedRepeatEvidenceEntries).toBe(3);
    expect(pruned.prunedRepeatEvidenceFiles).toBe(1);
    expect(pruned.prunedBytes).toBeGreaterThan(0);

    expect(await exists(deadOnlyFile)).toBe(false);
    expect(await exists(badShaFile)).toBe(true);
    // Mixed file keeps slot 1 aligned (slot 0 becomes null, trailing slot 2 trimmed).
    const mixedAfter = JSON.parse(await readFile(mixedFile, "utf8"));
    expect(mixedAfter.pages).toEqual([
      null,
      { manifestPath: whole.result.manifestPath, sha256: whole.result.manifestSha256, generation: 1 },
    ]);
  });

  it("prunes dead retired-batch terminal jobs and unreachable extraction-v4 caches while keeping live, Apple Health, minimized, text-window, and live-event-cited caches", async () => {
    const vaultRoot = await makeTempVault("murph-rt-prune-jobs-cache-");
    // Multi-page synthetic text note (>24k chars so clinicalDocumentTextWindow splits into >1 window).
    const longBody = "Synthetic clinical paragraph for testing multi-window cache retention. ".repeat(450);
    const html1 = `<html><body><a id="epiccitedata00000000-0000-4000-8000-000000000001"></a><p>${longBody}</p></body></html>`;
    const html2 = `<html><body><a id="epiccitedata00000000-0000-4000-8000-000000000002"></a><p>${longBody}</p></body></html>`;

    const gen1 = await importDocBatch({
      vaultRoot,
      runId: "run_prune_gen1",
      generation: 1,
      fetchedAt: "2026-12-01T01:00:00.000Z",
      html: html1,
      bound: false,
    });
    const gen2 = await importDocBatch({
      vaultRoot,
      runId: "run_prune_gen2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      html: html2,
      rememberPageIndex: 0,
    });
    // Also import a real Apple Health batch (healthkit-anchor manifest shape) to verify runtime pruning handles it cleanly.
    const realApple = await importAppleHealthClinicalBatch({
      vaultRoot,
      acceptedAt: "2026-12-01T02:00:00.000Z",
      assertCurrent: async () => {},
      body: Buffer.from(JSON.stringify({
        schemaVersion: 1,
        enrollmentId: randomUUID(),
        batchId: randomUUID(),
        clinicalType: "vitalSignRecord",
        chart: {
          sourceBundleHash: sha256("real-apple-health-bundle"),
          fhirBaseUrlHash: BASE_URL_HASH,
          patientIdHash: PATIENT_HASH,
        },
        records: [{
          release: "R4",
          resourceJson: JSON.stringify({
            resourceType: "Observation",
            id: "apple-vital-1",
            status: "final",
            subject: { reference: "Patient/synthetic-prune-patient" },
            effectiveDateTime: DOC_DATE,
            meta: { lastUpdated: "2026-06-01T10:00:00.000Z" },
            code: { coding: [{ system: "http://loinc.org", code: "8302-2" }] },
            valueQuantity: { value: 175, system: "http://unitsofmeasure.org", code: "cm" },
          }),
        }],
      })),
    });
    expect(realApple.snapshot?.manifestPath).toContain("raw/clinical/fhir/apple-health-");
    // Also import an Apple-prefixed attachment batch with no enrichment job so all-connection attachment discovery is tested independently.
    const appleConn = `apple-health-${sha256("apple-bundle")}`;
    const apple = await importDocBatch({
      vaultRoot,
      connectionId: appleConn,
      runId: "run_apple_1",
      generation: 1,
      fetchedAt: "2026-12-01T02:00:00.000Z",
      html: "<html><body><p>Apple Health synthetic note.</p></body></html>",
      docId: "apple-doc-1",
    });

    // Retire gen1 (both its attachment and page, or its live-cited attachment with contentDigest).
    const cls = await classifyClinicalRawRetirement({ vaultRoot });
    expect(cls.retirableFileCount).toBeGreaterThan(0);
    await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      retireClinicalRawBatches({ vaultRoot, batches: cls.retirableBatches, retiredAt: "2026-12-03T00:00:00.000Z" }),
    );

    const gen1Job = await writeTerminalJobFile(vaultRoot, gen1.result.manifestPath, gen1.result.manifestSha256, "blocked");
    const gen2Job = await writeTerminalJobFile(vaultRoot, gen2.result.manifestPath, gen2.result.manifestSha256, "complete");
    // Intentionally leave the Apple Health batch without an enrichment job so all-connection discovery alone must pin its cache.

    // Seed extraction-v4 cache entries:
    // 1. Dead unreachable cache dir (from an older retired/non-live hash).
    const deadKey = clinicalExtractionCacheDirectoryKey(sha256("dead-retired-copy"), "text/html", DOC_DATE);
    const deadCacheFile = await writeCacheEntry(vaultRoot, deadKey);
    // 2. Live gen2 bytes key.
    const liveBytesKey = clinicalExtractionCacheDirectoryKey(gen2.fileSha, "text/html", DOC_DATE);
    const liveBytesFile = await writeCacheEntry(vaultRoot, liveBytesKey);
    // 3. Live gen1 retired-but-live-event-cited bytes key (must stay because gen1's DocumentReference event is still live!).
    const liveEventRetiredKey = clinicalExtractionCacheDirectoryKey(gen1.fileSha, "text/html", DOC_DATE);
    const liveEventRetiredFile = await writeCacheEntry(vaultRoot, liveEventRetiredKey);
    // 4. Live gen2 multi-page text-window key.
    const textWindowShas = clinicalDocumentTextWindowCacheShas({
      mediaType: "text/html",
      extractedText: longBody,
      embeddedMedia: false,
    });
    expect(textWindowShas.length).toBeGreaterThan(1);
    const liveWindowKey = clinicalExtractionCacheDirectoryKey(textWindowShas[0]!, "text/html", DOC_DATE);
    const liveWindowFile = await writeCacheEntry(vaultRoot, liveWindowKey);
    // 5. Live Apple Health attachment key.
    const appleKey = clinicalExtractionCacheDirectoryKey(apple.fileSha, "text/html", DOC_DATE);
    const appleCacheFile = await writeCacheEntry(vaultRoot, appleKey);
    // 6. Non-hash file inside extraction-v4 stays untouched.
    const customNote = path.join(
      vaultRoot,
      ".runtime/operations/clinical-records/enrichment",
      CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY,
      "keep-me.txt",
    );
    await writeFile(customNote, "keep");

    const pruned = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(pruned.unreadableRuntimeState).toBe(false);
    expect(pruned.skippedDueToActiveEnrichment).toBe(false);
    expect(pruned.prunedEnrichmentJobs).toBe(1);
    expect(pruned.prunedExtractionCacheDirs).toBe(1);
    expect(pruned.prunedExtractionCacheFiles).toBe(1);

    expect(await exists(gen1Job)).toBe(false);
    expect(await exists(gen2Job)).toBe(true);
    expect(await exists(deadCacheFile)).toBe(false);
    expect(await exists(liveBytesFile)).toBe(true);
    expect(await exists(liveEventRetiredFile)).toBe(true);
    expect(await exists(liveWindowFile)).toBe(true);
    expect(await exists(appleCacheFile)).toBe(true);
    expect(await exists(customNote)).toBe(true);
    expect((await validateVault({ vaultRoot })).valid).toBe(true);
  });

  it("skips job and extraction-v4 pruning when enrichment is active (pending.json or pending status)", async () => {
    const vaultRoot = await makeTempVault("murph-rt-prune-active-");
    const gen1 = await importDocBatch({
      vaultRoot,
      runId: "run_act_1",
      generation: 1,
      fetchedAt: "2026-12-01T01:00:00.000Z",
      html: "<html><body><p>Active test note.</p></body></html>",
      bound: false,
    });
    const gen2 = await importDocBatch({
      vaultRoot,
      runId: "run_act_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      html: "<html><body><p>Active test note.</p></body></html>",
      rememberPageIndex: 0,
    });
    const cls = await classifyClinicalRawRetirement({ vaultRoot });
    await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      retireClinicalRawBatches({ vaultRoot, batches: cls.retirableBatches, retiredAt: "2026-12-03T00:00:00.000Z" }),
    );

    const gen1Job = await writeTerminalJobFile(vaultRoot, gen1.result.manifestPath, gen1.result.manifestSha256, "complete");
    const gen2Pending = await writeTerminalJobFile(vaultRoot, gen2.result.manifestPath, gen2.result.manifestSha256, "pending");
    const deadCache = await writeCacheEntry(vaultRoot, clinicalExtractionCacheDirectoryKey(sha256("dead-active"), "text/html", DOC_DATE));

    const pruned = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(pruned.skippedDueToActiveEnrichment).toBe(true);
    expect(pruned.unreadableRuntimeState).toBe(false);
    expect(pruned.prunedEnrichmentJobs).toBe(0);
    expect(pruned.prunedExtractionCacheDirs).toBe(0);
    expect(await exists(gen1Job)).toBe(true);
    expect(await exists(gen2Pending)).toBe(true);
    expect(await exists(deadCache)).toBe(true);
  });

  it("fails closed on corrupt repeat-evidence, pending.json, job files, manifests, or event ledgers", async () => {
    const vaultRoot = await makeTempVault("murph-rt-prune-corrupt-");
    const gen1 = await importDocBatch({
      vaultRoot,
      runId: "run_corrupt_1",
      generation: 1,
      fetchedAt: "2026-12-01T01:00:00.000Z",
      html: "<html><body><p>Corrupt test note.</p></body></html>",
      bound: false,
    });
    await importDocBatch({
      vaultRoot,
      runId: "run_corrupt_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      html: "<html><body><p>Corrupt test note.</p></body></html>",
      rememberPageIndex: 0,
    });
    const cls = await classifyClinicalRawRetirement({ vaultRoot });
    await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      retireClinicalRawBatches({ vaultRoot, batches: cls.retirableBatches, retiredAt: "2026-12-03T00:00:00.000Z" }),
    );
    const gen1Job = await writeTerminalJobFile(vaultRoot, gen1.result.manifestPath, gen1.result.manifestSha256, "complete");
    const deadCache = await writeCacheEntry(vaultRoot, clinicalExtractionCacheDirectoryKey(sha256("dead-corrupt"), "text/html", DOC_DATE));

    // 1. Corrupt repeat-evidence fails closed across all stages.
    const corruptRep = path.join(vaultRoot, ".runtime/operations/clinical-records/repeat-evidence/corrupt.json");
    await writeFile(corruptRep, "{not-json");
    const r1 = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(r1.unreadableRuntimeState).toBe(true);
    expect(await exists(gen1Job)).toBe(true);
    expect(await exists(deadCache)).toBe(true);
    await rm(corruptRep);

    // 2. Corrupt pending.json fails closed for jobs and extraction-v4.
    const pendingPath = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment/pending.json");
    await writeFile(pendingPath, "{bad");
    const r2 = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(r2.unreadableRuntimeState).toBe(true);
    expect(await exists(gen1Job)).toBe(true);
    expect(await exists(deadCache)).toBe(true);
    await rm(pendingPath);

    // 3. Unreadable manifest fails closed for extraction-v4 pruning (even if unrelated).
    const badManifestDir = path.join(vaultRoot, "raw/clinical/fhir", CONNECTION_ID, "crr_broken-batch-0");
    await mkdir(badManifestDir, { recursive: true });
    await writeFile(path.join(badManifestDir, "manifest.json"), "{}");
    const r3 = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(r3.unreadableRuntimeState).toBe(true);
    expect(await exists(deadCache)).toBe(true);
    await rm(badManifestDir, { recursive: true });

    // 4. Clean again -> now prunes dead cache.
    const r4 = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(r4.unreadableRuntimeState).toBe(false);
    expect(r4.prunedExtractionCacheDirs).toBe(1);
    expect(await exists(deadCache)).toBe(false);
  });

  it("preserves next-day checkRepeatedClinicalPage (terminalClinicalEnrichmentCovers) after real enrichment, retirement, and runtime pruning", async () => {
    const vaultRoot = await makeTempVault("murph-rt-prune-e2e-");
    const html1 = '<html><body><a id="epiccitedata00000000-0000-4000-8000-000000000011"></a><p>Heart rate 72 bpm.</p></body></html>';
    const html2 = '<html><body><a id="epiccitedata00000000-0000-4000-8000-000000000022"></a><p>Heart rate 72 bpm.</p></body></html>';
    const html3 = '<html><body><a id="epiccitedata00000000-0000-4000-8000-000000000033"></a><p>Heart rate 72 bpm.</p></body></html>';

    const gen1 = await importDocBatch({
      vaultRoot,
      runId: "run_e2e_1",
      generation: 1,
      fetchedAt: "2026-12-01T01:00:00.000Z",
      html: html1,
      bound: false,
    });
    const job1 = await enqueueClinicalEnrichment({
      vaultRoot,
      manifestPath: gen1.result.manifestPath,
      manifestSha256: gen1.result.manifestSha256,
    });
    await driveEnrichment(vaultRoot, job1.jobId);

    const gen2 = await importDocBatch({
      vaultRoot,
      runId: "run_e2e_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      html: html2,
      rememberPageIndex: 0,
    });
    const job2 = await enqueueClinicalEnrichment({
      vaultRoot,
      manifestPath: gen2.result.manifestPath,
      manifestSha256: gen2.result.manifestSha256,
      keptAttachments: gen2.result.keptDocumentAttachments,
    });
    await driveEnrichment(vaultRoot, job2.jobId);

    // Seed an unreachable extraction-v4 dir to prove dead cache pruning runs alongside live preservation.
    const deadCache = await writeCacheEntry(vaultRoot, clinicalExtractionCacheDirectoryKey(sha256("dead-e2e"), "text/html", DOC_DATE));

    // Retire gen1 and prune runtime artifacts.
    const cls = await classifyClinicalRawRetirement({ vaultRoot });
    expect(cls.retirableFileCount).toBeGreaterThan(0);
    const pruned = await withClinicalDuplicateCleanupLocks(vaultRoot, async () => {
      await retireClinicalRawBatches({ vaultRoot, batches: cls.retirableBatches, retiredAt: "2026-12-03T00:00:00.000Z" });
      return await pruneClinicalDuplicateCleanupRuntime({ vaultRoot });
    });
    expect(pruned.unreadableRuntimeState).toBe(false);
    expect(pruned.prunedEnrichmentJobs).toBe(1);
    expect(pruned.prunedExtractionCacheDirs).toBe(1);
    expect(await exists(deadCache)).toBe(false);

    // Next-day restamped sync (gen3) must still hit checkRepeatedClinicalPage + terminalClinicalEnrichmentCovers!
    const bytes3 = Buffer.from(html3, "utf8");
    const sha3 = sha256(bytes3);
    const content3 = makeDocBundle("doc-prune-1");
    const repeatHit = await checkRepeatedClinicalPage({
      vaultRoot,
      connectionId: CONNECTION_ID,
      retrievalJobId: "run_e2e_3-batch-0",
      retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
      evidenceRepresentation: "original-json-v1",
      sourceSystem: "epic-fhir",
      fhirBaseUrlHash: BASE_URL_HASH,
      patientIdHash: PATIENT_HASH,
      fetchedAt: "2026-12-03T01:00:00.000Z",
      generation: 3,
      requestedScopes: ["patient/DocumentReference.read", "offline_access"],
      grantedScopes: ["patient/DocumentReference.read", "offline_access"],
      retrievalSlices: [WHOLE_DOC_SLICE],
      completedRetrievalSlices: [],
      batch: { runId: "run_e2e_3", index: 0 },
      pages: [{ queryScopeId: WHOLE_DOC_SLICE.queryScopeId, sliceId: WHOLE_DOC_SLICE.sliceId, resourceType: "DocumentReference", content: content3 }],
      documentAttachments: [{
        parentPageSha256: sha256(content3),
        resourceType: "DocumentReference",
        resourceId: "doc-prune-1",
        attachmentIndex: 0,
        status: "downloaded",
        relativePath: `attachments/${sha3}.bin`,
        mediaType: "text/html",
        sha256: sha3,
        byteLength: bytes3.length,
      }],
      attachments: [{ relativePath: `attachments/${sha3}.bin`, contentBase64: bytes3.toString("base64") }],
      assertCurrent: async () => {},
    }, 0);
    expect(repeatHit).not.toBeNull();
    expect(repeatHit?.counts.rawFileCount).toBe(0);
    expect((await validateVault({ vaultRoot })).valid).toBe(true);
  });

  it("preserves structuredSources cache, minimized storedSha256 cache, and jobs whose retired.json is unbound", async () => {
    const vaultRoot = await makeTempVault("murph-rt-prune-guards-");
    const tinyPngBytes = Buffer.alloc(1024, 0x42);
    const htmlWithImg = `<html><body><p>Synthetic note for guard test.</p><img src="data:image/png;base64,${tinyPngBytes.toString("base64")}" /></body></html>`;
    const gen1 = await importDocBatch({
      vaultRoot,
      runId: "run_guard_1",
      generation: 1,
      fetchedAt: "2026-12-01T01:00:00.000Z",
      html: htmlWithImg,
      bound: false,
    });
    const gen2 = await importDocBatch({
      vaultRoot,
      runId: "run_guard_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      html: htmlWithImg,
      rememberPageIndex: 0,
    });

    // Write a tampered/unbound retired.json beside gen1 (manifestSha256 does not match gen1).
    const gen1Dir = path.posix.dirname(gen1.result.manifestPath);
    await writeFile(path.join(vaultRoot, gen1Dir, "retired.json"), JSON.stringify({
      schemaVersion: "murph.clinical-raw-retirement.v1",
      manifestSha256: sha256("other-manifest"),
      retiredAt: "2026-12-03T00:00:00.000Z",
      files: [gen1.att.relativePath],
    }));
    const gen1Job = await writeTerminalJobFile(vaultRoot, gen1.result.manifestPath, gen1.result.manifestSha256, "complete");

    // Minimize gen2's embedded image via the real storage owner so stored bytes & receipt match.
    const minimized = await minimizeClinicalDocumentImages({
      vaultRoot,
      manifestPath: gen2.result.manifestPath,
      manifestSha256: gen2.result.manifestSha256,
      attachmentRelativePath: gen2.att.relativePath,
      reviewedImageSha256s: [sha256(tinyPngBytes)],
    });
    expect(minimized.changed).toBe(true);
    const gen2Dir = path.posix.dirname(gen2.result.manifestPath);
    const receipt = JSON.parse(
      await readFile(path.join(vaultRoot, gen2Dir, `${gen2.att.relativePath}.storage.json`), "utf8"),
    ) as { stored: { sha256: string } };
    const minimizedSha = receipt.stored.sha256;
    expect(minimizedSha).not.toBe(gen2.fileSha);

    const minCacheFile = await writeCacheEntry(
      vaultRoot,
      clinicalExtractionCacheDirectoryKey(minimizedSha, "text/html", DOC_DATE),
    );
    const deadCacheFile = await writeCacheEntry(
      vaultRoot,
      clinicalExtractionCacheDirectoryKey(sha256("dead-guard"), "text/html", DOC_DATE),
    );

    // Also import a structured Observation source (narrative valueString) and prove its application/fhir+json cache stays.
    const obsSlice: ClinicalFhirRetrievalSlice = {
      queryScopeId: "observation-social-history",
      sliceId: "whole",
      resourceType: "Observation",
      coverage: "whole-family",
      queryFingerprint: sha256("epic-fhir-r4:Observation:social-history:v1"),
    };
    const obsBundle = JSON.stringify({
      resourceType: "Bundle",
      type: "searchset",
      entry: [{
        resource: {
          resourceType: "Observation",
          id: "obs-struct-1",
          status: "final",
          subject: { reference: "Patient/synthetic-prune-patient" },
          effectiveDateTime: DOC_DATE,
          code: { text: "Synthetic narrative" },
          valueString: "Heart rate 72 bpm.",
        },
      }],
    });
    const obsImported = await importClinicalFhirSnapshot({
      vaultRoot,
      connectionId: CONNECTION_ID,
      retrievalJobId: "run_obs_struct_1-batch-0",
      retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
      evidenceRepresentation: "original-json-v1",
      sourceSystem: "epic-fhir",
      fhirBaseUrlHash: BASE_URL_HASH,
      patientIdHash: PATIENT_HASH,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      generation: 2,
      requestedScopes: ["patient/Observation.read", "offline_access"],
      grantedScopes: ["patient/Observation.read", "offline_access"],
      retrievalSlices: [obsSlice],
      completedRetrievalSlices: [],
      batch: { runId: "run_obs_struct_1", index: 0 },
      pages: [{ queryScopeId: obsSlice.queryScopeId, sliceId: obsSlice.sliceId, resourceType: "Observation", content: obsBundle }],
      documentAttachments: [],
      attachments: [],
      assertCurrent: async () => {},
    }, 0);
    expect(obsImported.structuredEnrichmentSources).toHaveLength(1);
    const structSource = obsImported.structuredEnrichmentSources?.[0];
    if (!structSource) throw new Error("Expected a structured enrichment source.");
    const obsJobPath = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment", `${obsImported.manifestSha256}.json`);
    await writeFile(obsJobPath, JSON.stringify({
      schema: "murph.clinical-enrichment.v3",
      jobId: obsImported.manifestSha256,
      root: { manifestPath: obsImported.manifestPath, sha256: obsImported.manifestSha256 },
      attachmentIndex: 0,
      structuredSources: [structSource],
      resourceIndex: 1,
      page: 1,
      status: "complete",
      counts: { created: 0, existing: 0, held: 0, pages: 1, documents: 1 },
      holdReasons: [],
    }));
    const structCacheFile = await writeCacheEntry(
      vaultRoot,
      clinicalExtractionCacheDirectoryKey(structSource.sha256, "application/fhir+json", DOC_DATE),
    );

    // Unbound retired.json on gen1 makes gen1 unreadable -> Stage 2 preserves gen1Job, Stage 3 fails closed.
    const rUnbound = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(rUnbound.unreadableRuntimeState).toBe(true);
    expect(await exists(gen1Job)).toBe(true);
    expect(await exists(minCacheFile)).toBe(true);
    expect(await exists(structCacheFile)).toBe(true);
    expect(await exists(deadCacheFile)).toBe(true);

    // Fix gen1's retired.json to match gen1's manifest -> now gen1Job & deadCache prune, while minimized & structured caches stay!
    await writeFile(path.join(vaultRoot, gen1Dir, "retired.json"), JSON.stringify({
      schemaVersion: "murph.clinical-raw-retirement.v1",
      manifestSha256: gen1.result.manifestSha256,
      retiredAt: "2026-12-03T00:00:00.000Z",
      files: [gen1.att.relativePath],
    }));
    const rClean = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(rClean.unreadableRuntimeState).toBe(false);
    expect(rClean.prunedEnrichmentJobs).toBe(1);
    expect(rClean.prunedExtractionCacheDirs).toBe(1);
    expect(await exists(gen1Job)).toBe(false);
    expect(await exists(obsJobPath)).toBe(true);
    expect(await exists(deadCacheFile)).toBe(false);
    expect(await exists(minCacheFile)).toBe(true);
    expect(await exists(structCacheFile)).toBe(true);
  });

  it("yields cleanly when shouldYield returns true or deadline expires after progress", async () => {
    const vaultRoot = await makeTempVault("murph-rt-prune-yield-");
    await expect(
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot, shouldYield: () => true }),
    ).rejects.toThrow(ClinicalDuplicateCleanupYieldedError);

    // Seed two dead retired jobs so deadline exhaustion after the first deletion yields cleanly without backoff.
    const html = "<html><body><p>Deadline yield synthetic note.</p></body></html>";
    const gen1 = await importDocBatch({ vaultRoot, runId: "run_dl_1", generation: 1, fetchedAt: "2026-12-01T01:00:00.000Z", html });
    const gen2 = await importDocBatch({ vaultRoot, runId: "run_dl_2", generation: 2, fetchedAt: "2026-12-02T01:00:00.000Z", html });
    const gen3 = await importDocBatch({ vaultRoot, runId: "run_dl_3", generation: 3, fetchedAt: "2026-12-03T01:00:00.000Z", html, rememberPageIndex: 0 });
    const cls = await classifyClinicalRawRetirement({ vaultRoot });
    await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      retireClinicalRawBatches({ vaultRoot, batches: cls.retirableBatches, retiredAt: "2026-12-04T00:00:00.000Z" }),
    );
    const job1 = await writeTerminalJobFile(vaultRoot, gen1.result.manifestPath, gen1.result.manifestSha256, "complete");
    const job2 = await writeTerminalJobFile(vaultRoot, gen2.result.manifestPath, gen2.result.manifestSha256, "complete");
    await writeTerminalJobFile(vaultRoot, gen3.result.manifestPath, gen3.result.manifestSha256, "complete");

    await expect(
      withClinicalDuplicateCleanupLocks(vaultRoot, () =>
        pruneClinicalDuplicateCleanupRuntime({
          vaultRoot,
          deadlineAt: 100,
          now: () => 200,
          madeProgressBeforePrune: false,
        }),
      ),
    ).rejects.toThrow(ClinicalDuplicateCleanupYieldedError);
    // Exactly one dead job was deleted before the deadline check yielded cleanly.
    const remaining = [await exists(job1), await exists(job2)].filter(Boolean).length;
    expect(remaining).toBe(1);
  });

  it("refuses symlinked runtime directories and symlinked job files without touching external targets", async () => {
    const vaultRoot = await makeTempVault("murph-rt-prune-symlink-");
    const outsideDir = await mkdtemp(path.join(tmpdir(), "murph-rt-outside-"));
    tempDirs.push(outsideDir);
    const outsideHashDir = path.join(outsideDir, sha256("outside-target"));
    await mkdir(outsideHashDir, { recursive: true });
    const outsideFile = path.join(outsideHashDir, "1.json");
    await writeFile(outsideFile, '{"keep":true}');

    const enrDir = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment");
    await mkdir(enrDir, { recursive: true });
    await symlink(outsideDir, path.join(enrDir, CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY));

    const symlinkCacheResult = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(symlinkCacheResult.unreadableRuntimeState).toBe(true);
    expect(symlinkCacheResult.prunedExtractionCacheDirs).toBe(0);
    expect(await exists(outsideFile)).toBe(true);

    // Replace cache symlink with a symlinked job file inside enrichment/.
    await rm(path.join(enrDir, CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY));
    const externalJob = path.join(outsideDir, "job.json");
    await writeFile(externalJob, "{}");
    await symlink(externalJob, path.join(enrDir, `${sha256("symlinked-job")}.json`));
    const symlinkJobResult = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(symlinkJobResult.unreadableRuntimeState).toBe(true);
  });

  it("pins external job IDs, preserves multi-page text windows across parent dates, rejects duplicate retired.json / partial jobs / bad bytes / manifestless dirs, and preserves malformed-row document pins and duplicate keptAttachments", async () => {
    const vaultRoot = await makeTempVault("murph-rt-prune-hardening-");
    const longBody = Array.from({ length: 420 }, (_, i) => `Synthetic multi-page clinical observation line ${i} for cross-date text window proof.`).join(" ");
    const html = `<html><body><p>${longBody}</p></body></html>`;
    const altDate = "2026-06-15T10:00:00.000Z";

    // Batch 1 (DOC_DATE) and Batch 2 (altDate) share identical multi-page text bytes under different parent dates.
    const gen1 = await importDocBatch({
      vaultRoot,
      runId: "run_xdate_1",
      generation: 1,
      fetchedAt: "2026-12-01T01:00:00.000Z",
      html,
      docId: "doc-xdate-1",
      date: DOC_DATE,
    });
    const gen2 = await importDocBatch({
      vaultRoot,
      runId: "run_xdate_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      html,
      docId: "doc-xdate-2",
      date: altDate,
      rememberPageIndex: 0,
    });
    const cls = await classifyClinicalRawRetirement({ vaultRoot });
    await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      retireClinicalRawBatches({ vaultRoot, batches: cls.retirableBatches, retiredAt: "2026-12-03T00:00:00.000Z" }),
    );
    const gen1JobPath = await writeTerminalJobFile(vaultRoot, gen1.result.manifestPath, gen1.result.manifestSha256, "complete");

    // Seed duplicate keptAttachments indexes on gen2's job so both first and second hashes must stay pinned.
    const dupShaA = sha256("kept-dup-first");
    const dupShaB = sha256("kept-dup-second");
    const gen2JobPath = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment", `${gen2.result.manifestSha256}.json`);
    await writeFile(gen2JobPath, JSON.stringify({
      schema: "murph.clinical-enrichment.v3",
      jobId: gen2.result.manifestSha256,
      root: { manifestPath: gen2.result.manifestPath, sha256: gen2.result.manifestSha256 },
      attachmentIndex: 1,
      keptAttachments: [
        { attachmentIndex: 0, revision: "rev-1", sha256: dupShaA },
        { attachmentIndex: 0, revision: "rev-2", sha256: dupShaB },
      ],
      page: 1,
      status: "complete",
      counts: { created: 0, existing: 0, held: 0, pages: 1, documents: 1 },
      holdReasons: [],
    }));

    const windowShas = clinicalDocumentTextWindowCacheShas({ mediaType: "text/html", extractedText: longBody, embeddedMedia: false });
    expect(windowShas.length).toBeGreaterThan(1);
    const gen1DateWindowFile = await writeCacheEntry(vaultRoot, clinicalExtractionCacheDirectoryKey(windowShas[0]!, "text/html", DOC_DATE));
    const gen2DateWindowFile = await writeCacheEntry(vaultRoot, clinicalExtractionCacheDirectoryKey(windowShas[0]!, "text/html", altDate));
    const dupAFile = await writeCacheEntry(vaultRoot, clinicalExtractionCacheDirectoryKey(dupShaA, "text/html", altDate));
    const dupBFile = await writeCacheEntry(vaultRoot, clinicalExtractionCacheDirectoryKey(dupShaB, "text/html", altDate));
    const deadFile = await writeCacheEntry(vaultRoot, clinicalExtractionCacheDirectoryKey(sha256("dead-hardening"), "text/html", DOC_DATE));

    // 1. External pinnedEnrichmentJobIds protects gen1's terminal retired job even with empty pending.json.
    const pinnedRes = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({
        vaultRoot,
        pinnedEnrichmentJobIds: new Set([gen1.result.manifestSha256]),
      }),
    );
    expect(pinnedRes.unreadableRuntimeState).toBe(false);
    expect(pinnedRes.prunedEnrichmentJobs).toBe(0);
    expect(pinnedRes.prunedExtractionCacheDirs).toBe(1);
    expect(await exists(gen1JobPath)).toBe(true);
    expect(await exists(deadFile)).toBe(false);
    expect(await exists(gen1DateWindowFile)).toBe(true);
    expect(await exists(gen2DateWindowFile)).toBe(true);
    expect(await exists(dupAFile)).toBe(true);
    expect(await exists(dupBFile)).toBe(true);

    // 2. Even after gen1's job is pruned, its retired live-cited document's cross-date text-window cache stays pinned!
    const unpinnedRes = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(unpinnedRes.unreadableRuntimeState).toBe(false);
    expect(unpinnedRes.prunedEnrichmentJobs).toBe(1);
    expect(await exists(gen1JobPath)).toBe(false);
    expect(await exists(gen1DateWindowFile)).toBe(true);
    expect(await exists(gen2DateWindowFile)).toBe(true);

    // 3. Malformed ledger row (invalid lifecycle) still preserves document-level pins when the parent page is retired.
    const malHtml = "<html><body><p>Malformed row synthetic note.</p></body></html>";
    await importDocBatch({ vaultRoot, runId: "run_mal_1", generation: 1, fetchedAt: "2026-12-01T01:00:00.000Z", html: malHtml, docId: "doc-malformed-1" });
    const mal2 = await importDocBatch({ vaultRoot, runId: "run_mal_2", generation: 2, fetchedAt: "2026-12-02T01:00:00.000Z", html: malHtml, docId: "doc-malformed-1", bound: false });
    await importDocBatch({ vaultRoot, runId: "run_mal_3", generation: 3, fetchedAt: "2026-12-03T01:00:00.000Z", html: malHtml, docId: "doc-malformed-1", rememberPageIndex: 0 });
    const malCls = await classifyClinicalRawRetirement({ vaultRoot });
    await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      retireClinicalRawBatches({ vaultRoot, batches: malCls.retirableBatches, retiredAt: "2026-12-04T00:00:00.000Z" }),
    );
    const mal2Dir = path.posix.dirname(mal2.result.manifestPath);
    const mal2Manifest = JSON.parse(await readFile(path.join(vaultRoot, mal2.result.manifestPath), "utf8")) as {
      resourceFiles: Array<{ relativePath: string }>;
    };
    const mal2PageRel = `${mal2Dir}/${mal2Manifest.resourceFiles[0]!.relativePath}`;
    // Confirm mal2's parent page itself was retired (so parent dates must come from liveEvents/survivingParentDates).
    expect(await exists(path.join(vaultRoot, mal2PageRel))).toBe(false);
    const invalidShard = path.join(vaultRoot, "ledger/events/2026/2026-06.jsonl");
    const gen1Dir = path.posix.dirname(gen1.result.manifestPath);
    const malformedDate = "2026-06-20T10:00:00.000Z";
    const malformedDocKeyFile = await writeCacheEntry(vaultRoot, clinicalExtractionCacheDirectoryKey(mal2.fileSha, "text/html", malformedDate));
    await writeFile(invalidShard, `${await readFile(invalidShard, "utf8")}${JSON.stringify({
      id: "evt_invalid_lifecycle_1",
      lifecycle: { revision: 0 },
      occurredAt: malformedDate,
      rawRefs: [mal2PageRel],
      evidence: [{ rawRef: mal2PageRel, sourceLabel: "DocumentReference/doc-malformed-1" }],
    })}\n`);
    const malformedRes = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(malformedRes.unreadableRuntimeState).toBe(false);
    expect(await exists(malformedDocKeyFile)).toBe(true);

    // 4. Duplicate file in retired.json is rejected (matching Core).
    const retiredJsonPath = path.join(vaultRoot, gen1Dir, "retired.json");
    const origRetired = await readFile(retiredJsonPath, "utf8");
    const parsedRetired = JSON.parse(origRetired) as { files: string[]; [k: string]: unknown };
    await writeFile(retiredJsonPath, JSON.stringify({ ...parsedRetired, files: [...parsedRetired.files, parsedRetired.files[0]] }));
    const dupRetiredRes = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(dupRetiredRes.unreadableRuntimeState).toBe(true);
    await writeFile(retiredJsonPath, origRetired);

    // 5. Non-empty batch dir missing manifest.json triggers unreadableRuntimeState even with no dead caches.
    const manifestlessDir = path.join(vaultRoot, "raw/clinical/fhir", CONNECTION_ID, "run_manifestless-batch-0");
    await mkdir(path.join(manifestlessDir, "attachments"), { recursive: true });
    await writeFile(path.join(manifestlessDir, "attachments/stray.bin"), "stray");
    const manifestlessRes = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(manifestlessRes.unreadableRuntimeState).toBe(true);
    await rm(manifestlessDir, { recursive: true, force: true });

    // 6. Partial job missing schema/counts is rejected by the owner job parser.
    const partialJobPath = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment", `${sha256("partial-job")}.json`);
    await writeFile(partialJobPath, JSON.stringify({
      jobId: sha256("partial-job"),
      status: "complete",
      root: { manifestPath: gen1.result.manifestPath, sha256: sha256("partial-job") },
    }));
    const partialJobRes = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(partialJobRes.unreadableRuntimeState).toBe(true);
    await rm(partialJobPath, { force: true });

    // 7. Corrupted on-disk attachment bytes fail closed via readClinicalStoredDocument.
    const gen2AttPath = path.join(vaultRoot, path.posix.dirname(gen2.result.manifestPath), gen2.att.relativePath);
    const origAttBytes = await readFile(gen2AttPath);
    await writeFile(gen2AttPath, "corrupted-bytes");
    const corruptAttRes = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(corruptAttRes.unreadableRuntimeState).toBe(true);
    await writeFile(gen2AttPath, origAttBytes);

    // 8. Unexplained missing unretired attachment fails closed instead of treating its cache as dead.
    await rm(gen2AttPath);
    const missingUnretiredRes = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(missingUnretiredRes.unreadableRuntimeState).toBe(true);
    await writeFile(gen2AttPath, origAttBytes);

    // 9. Blank-ID malformed rows do not overwrite one another in the revision map.
    const blankIdDate = "2026-06-21T10:00:00.000Z";
    const blankIdDocKeyFile = await writeCacheEntry(vaultRoot, clinicalExtractionCacheDirectoryKey(mal2.fileSha, "text/html", blankIdDate));
    await writeFile(invalidShard, `${await readFile(invalidShard, "utf8")}${JSON.stringify({
      id: "   ",
      occurredAt: blankIdDate,
      rawRefs: [mal2PageRel],
      evidence: [{ rawRef: mal2PageRel, sourceLabel: "DocumentReference/doc-malformed-1" }],
    })}\n${JSON.stringify({
      id: "   ",
      occurredAt: "2026-06-22T10:00:00.000Z",
      rawRefs: [],
    })}\n`);
    const blankIdRes = await withClinicalDuplicateCleanupLocks(vaultRoot, () =>
      pruneClinicalDuplicateCleanupRuntime({ vaultRoot }),
    );
    expect(blankIdRes.unreadableRuntimeState).toBe(false);
    expect(await exists(blankIdDocKeyFile)).toBe(true);
  });
});
