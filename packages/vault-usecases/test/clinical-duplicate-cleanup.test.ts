import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  hashClinicalFhirBaseUrl,
  hashClinicalFhirPatientId,
  type ClinicalDocumentAttachment,
  type ClinicalFhirRetrievalSlice,
} from "@murphai/clinical-records";
import { CLINICAL_RECEIPT_PROTOCOL } from "@murphai/clinical-records/retrieval-limits";
import {
  archiveClosedEventLedgerShards,
  clinicalChangeRunRef,
  deleteEvent,
  findEventByExternalRef,
  initializeVault,
  readClinicalPresentationAliases,
  validateVault,
} from "@murphai/core";
import {
  buildExportPack,
  listCanonicalEntities,
  listMetricPoints,
  readVaultTolerant,
} from "@murphai/query";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CLINICAL_DUPLICATE_CLEANUP_CUTOFF_ISO,
  ClinicalDuplicateCleanupYieldedError,
  classifyClinicalDuplicateRuns,
  countClinicalRecordsRuntimeSubdirs,
  executeClinicalDuplicateRunCleanup,
  pruneEmptyClinicalDuplicateBatchDirectories,
  recheckClinicalDuplicateRunsUnderLocks,
} from "../src/clinical-duplicate-cleanup.ts";
import {
  checkRepeatedClinicalPage,
  importAppleHealthClinicalBatch,
  importClinicalFhirSnapshot,
  minimizeClinicalDocumentImages,
  writeClinicalFhirRetrievalCheckpoint,
  type ClinicalFhirSnapshotAttachment,
  type ClinicalFhirSnapshotImportInput,
} from "../src/clinical-records.ts";
import * as clinicalEnrichment from "../src/clinical-enrichment.ts";

const fsSpy = vi.hoisted(() => ({
  onReadPath: null as null | ((filePath: string) => void),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      if (fsSpy.onReadPath && typeof args[0] === "string") {
        fsSpy.onReadPath(args[0]);
      }
      return actual.createReadStream(...args);
    },
    promises: {
      ...actual.promises,
      readFile: (...args: Parameters<typeof actual.promises.readFile>) => {
        if (fsSpy.onReadPath && typeof args[0] === "string") {
          fsSpy.onReadPath(args[0]);
        }
        return actual.promises.readFile(...args);
      },
      open: (...args: Parameters<typeof actual.promises.open>) => {
        if (fsSpy.onReadPath && typeof args[0] === "string") {
          fsSpy.onReadPath(args[0]);
        }
        return actual.promises.open(...args);
      },
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      if (fsSpy.onReadPath && typeof args[0] === "string") {
        fsSpy.onReadPath(args[0]);
      }
      return actual.readFile(...args);
    },
    open: (...args: Parameters<typeof actual.open>) => {
      if (fsSpy.onReadPath && typeof args[0] === "string") {
        fsSpy.onReadPath(args[0]);
      }
      return actual.open(...args);
    },
  };
});

const tempRoots: string[] = [];

async function createVault(createdAt = "2020-01-01T00:00:00.000Z"): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "murph-clinical-cleanup-"));
  tempRoots.push(root);
  await initializeVault({ vaultRoot: root, timezone: "UTC", createdAt });
  return root;
}

afterEach(async () => {
  fsSpy.onReadPath = null;
  while (tempRoots.length > 0) {
    await rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const BASE_URL_1 = "https://synthetic-ehr-a.example.test/r4";
const BASE_URL_HASH_1 = hashClinicalFhirBaseUrl(BASE_URL_1);
const PATIENT_HASH_1 = hashClinicalFhirPatientId("synthetic-patient-1");
const CONNECTION_1 = "conn_synthetic_a";

const OBS_SLICE_WHOLE: ClinicalFhirRetrievalSlice = {
  queryScopeId: "observation-labs",
  sliceId: "whole",
  resourceType: "Observation",
  coverage: "whole-family",
  queryFingerprint: sha256("epic-fhir-r4:Observation:search:patient:category=laboratory:_count=100:v1"),
};

const VITALS_SLICE_WHOLE: ClinicalFhirRetrievalSlice = {
  queryScopeId: "vital-sign-observations",
  sliceId: "whole",
  resourceType: "Observation",
  coverage: "whole-family",
  queryFingerprint: sha256("epic-fhir-r4:Observation:search:patient:category=vital-signs:_count=100:v1"),
};

const DOC_SUMMARY_SLICE_WHOLE: ClinicalFhirRetrievalSlice = {
  queryScopeId: "document-references-summaries",
  sliceId: "whole",
  resourceType: "DocumentReference",
  coverage: "whole-family",
  queryFingerprint: sha256("epic-fhir-r4:DocumentReference:search:patient:category=summary-document:_count=100:v1"),
};

const DOC_CLINICAL_NOTE_SLICE_WHOLE: ClinicalFhirRetrievalSlice = {
  queryScopeId: "document-references-notes",
  sliceId: "whole",
  resourceType: "DocumentReference",
  coverage: "whole-family",
  queryFingerprint: sha256("epic-fhir-r4:DocumentReference:search:patient:category=clinical-note:_count=100:v1"),
};

const CAREPLAN_SLICE_WHOLE_LEGACY: ClinicalFhirRetrievalSlice = {
  queryScopeId: "care-plans-longitudinal",
  sliceId: "whole",
  resourceType: "CarePlan",
  coverage: "whole-family",
  queryFingerprint: sha256("epic-fhir-r4:CarePlan:search:patient:category=longitudinal:legacy"),
};

const CAREPLAN_SLICE_WHOLE_CORRECTED: ClinicalFhirRetrievalSlice = {
  queryScopeId: "care-plans-longitudinal",
  sliceId: "whole",
  resourceType: "CarePlan",
  coverage: "whole-family",
  queryFingerprint: sha256("epic-fhir-r4:CarePlan:search:patient:category=736378000:corrected"),
};

function vitalsBoundedSlice(dateKey: string): ClinicalFhirRetrievalSlice {
  return {
    ...VITALS_SLICE_WHOLE,
    coverage: "bounded-window",
    sliceId: `daily-${dateKey}`,
    from: `${dateKey}T00:00:00.000Z`,
    to: `${dateKey}T23:59:59.000Z`,
  };
}

function searchBundle(resources: unknown[], opts: { id?: string; lastUpdated?: string; fullUrlPrefix?: string; extra?: Record<string, unknown> } = {}): string {
  return JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    id: opts.id ?? randomUUID(),
    meta: { lastUpdated: opts.lastUpdated ?? "2026-12-01T00:00:00.000Z" },
    link: [{ relation: "self", url: `${BASE_URL_1}/search?id=${opts.id ?? "1"}` }],
    total: resources.length,
    entry: resources.map((resource, index) => ({
      fullUrl: opts.fullUrlPrefix
        ? `${opts.fullUrlPrefix}/${index}`
        : `urn:uuid:00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      resource,
    })),
    ...(opts.extra ?? {}),
  });
}

function labObservation(id = "obs-lab-1", value = 101, lastUpdated = "2026-06-01T10:00:00.000Z") {
  return {
    resourceType: "Observation",
    id,
    status: "final",
    meta: { lastUpdated },
    subject: { reference: "Patient/synthetic-patient-1" },
    effectiveDateTime: "2026-06-01T09:00:00.000Z",
    category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "laboratory" }] }],
    code: { coding: [{ system: "http://loinc.org", code: "2345-7", display: "Glucose" }], text: "Glucose" },
    valueQuantity: { value, unit: "mg/dL", system: "http://unitsofmeasure.org", code: "mg/dL" },
  };
}

function vitalObservation(id = "obs-vital-1", value = 172, lastUpdated = "2026-06-01T10:00:00.000Z") {
  return {
    resourceType: "Observation",
    id,
    status: "final",
    meta: { lastUpdated },
    subject: { reference: "Patient/synthetic-patient-1" },
    effectiveDateTime: "2026-06-01T09:00:00.000Z",
    category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
    code: { coding: [{ system: "http://loinc.org", code: "8302-2" }] },
    valueQuantity: { value, unit: "cm", system: "http://unitsofmeasure.org", code: "cm" },
  };
}

function documentReference(id: string, mediaType: string, opts: { lastUpdated?: string; date?: string } = {}) {
  return {
    resourceType: "DocumentReference",
    id,
    status: "current",
    ...(opts.lastUpdated ? { meta: { lastUpdated: opts.lastUpdated } } : {}),
    date: opts.date ?? "2026-05-15T12:00:00.000Z",
    subject: { reference: "Patient/synthetic-patient-1" },
    content: [{ attachment: { contentType: mediaType, url: `Binary/${id}` } }],
  };
}

function summaryXml(stamp: { docId: string; version: string; generatedAt: string; bodyText?: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ClinicalDocument xmlns="urn:hl7-org:v3">
  <id root="${stamp.docId}"/>
  <versionNumber value="${stamp.version}"/>
  <effectiveTime value="${stamp.generatedAt}"/>
  <author><time value="${stamp.generatedAt}"/></author>
  <component><structuredBody><component><section>
    <id root="${stamp.docId.replace(/^1\./, "2.")}"/>
    <text>${stamp.bodyText ?? "Synthetic summary note: Heart rate 68 bpm."}</text>
  </section></component></structuredBody></component>
</ClinicalDocument>`;
}

interface BatchPageSpec {
  slice: ClinicalFhirRetrievalSlice;
  content: string;
  attachments?: Array<{
    resourceType: "DocumentReference" | "DiagnosticReport";
    resourceId: string;
    attachmentIndex?: number;
    mediaType: string;
    bytes?: Buffer;
    unavailableErrorCode?: string;
  }>;
  errors?: ClinicalFhirSnapshotImportInput["errors"];
  rememberLocator?: boolean;
}

async function importBatchedRun(input: {
  vaultRoot: string;
  connectionId?: string;
  runId: string;
  generation: number;
  fetchedAt: string;
  pages: BatchPageSpec[];
  requestedScopes?: string[];
  grantedScopes?: string[];
}) {
  const connectionId = input.connectionId ?? CONNECTION_1;
  const requestedScopes = input.requestedScopes ?? ["patient/Observation.read", "patient/DocumentReference.read", "offline_access"];
  const grantedScopes = input.grantedScopes ?? requestedScopes;
  let previous: { manifestPath: string; sha256: string } | undefined;
  const results = [];

  for (let index = 0; index < input.pages.length; index += 1) {
    const pageSpec = input.pages[index]!;
    const pageSha = sha256(pageSpec.content);
    const documentAttachments: ClinicalDocumentAttachment[] = [];
    const attachments: ClinicalFhirSnapshotAttachment[] = [];
    for (const att of pageSpec.attachments ?? []) {
      const attachmentIndex = att.attachmentIndex ?? 0;
      if (att.unavailableErrorCode) {
        documentAttachments.push({
          parentPageSha256: pageSha,
          resourceType: att.resourceType,
          resourceId: att.resourceId,
          attachmentIndex,
          status: "unavailable",
          errorCode: att.unavailableErrorCode,
        });
      } else if (att.bytes) {
        const digest = sha256(att.bytes);
        const relativePath = `attachments/${digest}.bin`;
        documentAttachments.push({
          parentPageSha256: pageSha,
          resourceType: att.resourceType,
          resourceId: att.resourceId,
          attachmentIndex,
          status: "downloaded",
          relativePath,
          mediaType: att.mediaType,
          sha256: digest,
          byteLength: att.bytes.length,
        });
        attachments.push({ relativePath, contentBase64: att.bytes.toString("base64") });
      }
    }

    const snapshotInput: ClinicalFhirSnapshotImportInput = {
      vaultRoot: input.vaultRoot,
      connectionId,
      retrievalJobId: `${input.runId}-batch-${index}`,
      retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
      evidenceRepresentation: "original-json-v1",
      sourceSystem: "epic-fhir",
      fhirBaseUrlHash: BASE_URL_HASH_1,
      patientIdHash: PATIENT_HASH_1,
      fetchedAt: input.fetchedAt,
      generation: input.generation,
      requestedScopes,
      grantedScopes,
      retrievalSlices: [pageSpec.slice],
      completedRetrievalSlices: [],
      batch: {
        runId: input.runId,
        index,
        ...(previous ? { previous } : {}),
      },
      pages: [
        {
          queryScopeId: pageSpec.slice.queryScopeId,
          sliceId: pageSpec.slice.sliceId,
          resourceType: pageSpec.slice.resourceType,
          content: pageSpec.content,
        },
      ],
      ...(documentAttachments.length > 0 ? { documentAttachments, attachments } : {}),
      ...(pageSpec.errors ? { errors: pageSpec.errors } : {}),
      assertCurrent: async () => {},
    };
    const result = await importClinicalFhirSnapshot(snapshotInput, pageSpec.rememberLocator ? 0 : undefined);
    previous = { manifestPath: result.manifestPath, sha256: result.manifestSha256 };
    results.push(result);
  }
  return results;
}

async function setupBaselineWithCandidate(
  vaultRoot: string,
  candidatePages: BatchPageSpec[],
  keeperPages: BatchPageSpec[],
  opts: {
    gen1Pages?: BatchPageSpec[];
    gen2FetchedAt?: string;
    gen7FetchedAt?: string;
  } = {},
) {
  const gen1 = await importBatchedRun({
    vaultRoot,
    runId: "run_gen_1",
    generation: 1,
    fetchedAt: "2026-12-01T01:00:00.000Z",
    pages: opts.gen1Pages ?? keeperPages,
  });
  const gen2 = await importBatchedRun({
    vaultRoot,
    runId: "run_gen_2",
    generation: 2,
    fetchedAt: opts.gen2FetchedAt ?? "2026-12-02T01:00:00.000Z",
    pages: candidatePages,
  });
  const gen7 = await importBatchedRun({
    vaultRoot,
    runId: "run_gen_7",
    generation: 7,
    fetchedAt: opts.gen7FetchedAt ?? "2026-12-07T01:00:00.000Z",
    pages: keeperPages.map((page) => ({ ...page, rememberLocator: true })),
  });
  return { gen1, gen2, gen7 };
}

async function assertCleanVaultParity(cleanedVault: string, controlVault: string) {
  const validation = await validateVault({ vaultRoot: cleanedVault });
  expect(validation.valid).toBe(true);

  const nonAuditEntities = async (root: string) =>
    (await listCanonicalEntities(root, { limit: 500 }))
      .filter((entity) => entity.family !== "audit")
      .sort((a, b) => a.entityId.localeCompare(b.entityId));

  expect(await nonAuditEntities(cleanedVault)).toEqual(await nonAuditEntities(controlVault));
  expect(await listMetricPoints(cleanedVault, { limit: 500 })).toEqual(await listMetricPoints(controlVault, { limit: 500 }));
  expect(await readClinicalPresentationAliases(cleanedVault)).toEqual(await readClinicalPresentationAliases(controlVault));

  const normalizeExportPack = async (root: string) => {
    const model = await readVaultTolerant(root);
    const pack = buildExportPack(model, { packId: "parity", generatedAt: "2026-12-08T00:00:00.000Z" });
    return {
      health: pack.health,
      journalEntries: pack.journalEntries,
      dailySampleSummaries: pack.dailySampleSummaries,
      entities: pack.entities.filter((entity) => entity.family !== "audit"),
    };
  };
  expect(await normalizeExportPack(cleanedVault)).toEqual(await normalizeExportPack(controlVault));
}

describe("clinical duplicate raw cleanup — core retire, parity, repeat-elision, and Apple pairing", () => {
  it("retires superseded pre-cutoff runs (including bounded windows, regenerated summary XML, and blocked #5688 jobs) while preserving gen 1, gen 7, parity, repeat elision, and Apple pairing", async () => {
    const vaultRoot = await createVault();
    const lab = labObservation();
    const vital = vitalObservation();
    const docSummary = documentReference("doc-sum-1", "application/xml", { lastUpdated: "2026-06-01T10:00:00.000Z" });
    const docHeld = documentReference("doc-held-1", "application/pdf", { lastUpdated: "2026-06-01T10:00:00.000Z" });

    const summaryGen1 = Buffer.from(summaryXml({ docId: "1.2.3.1", version: "1", generatedAt: "20261201010000+0000" }));
    const summaryGen2 = Buffer.from(summaryXml({ docId: "1.2.3.2", version: "2", generatedAt: "20261202010000+0000" }));
    const summaryGen7 = Buffer.from(summaryXml({ docId: "1.2.3.7", version: "7", generatedAt: "20261207010000+0000" }));

    await importBatchedRun({
      vaultRoot,
      runId: "run_gen_1",
      generation: 1,
      fetchedAt: "2026-12-01T01:00:00.000Z",
      pages: [
        { slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) },
        { slice: VITALS_SLICE_WHOLE, content: searchBundle([vital]) },
        {
          slice: DOC_SUMMARY_SLICE_WHOLE,
          content: searchBundle([docSummary, docHeld]),
          attachments: [
            { resourceType: "DocumentReference", resourceId: "doc-sum-1", mediaType: "application/xml", bytes: summaryGen1 },
            { resourceType: "DocumentReference", resourceId: "doc-held-1", mediaType: "application/pdf", unavailableErrorCode: "provider_unavailable" },
          ],
        },
      ],
    });

    // Gen 2: bounded window (non-empty) + whole slice + regenerated summary XML + unavailable attachment (#5688 blocked job)
    const gen2 = await importBatchedRun({
      vaultRoot,
      runId: "run_gen_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      pages: [
        { slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) },
        { slice: vitalsBoundedSlice("2026-12-02"), content: searchBundle([vital]) },
        {
          slice: DOC_SUMMARY_SLICE_WHOLE,
          content: searchBundle([docSummary, docHeld]),
          attachments: [
            { resourceType: "DocumentReference", resourceId: "doc-sum-1", mediaType: "application/xml", bytes: summaryGen2 },
            { resourceType: "DocumentReference", resourceId: "doc-held-1", mediaType: "application/pdf", unavailableErrorCode: "provider_unavailable" },
          ],
        },
      ],
    });
    // Simulate a #5688 terminal blocked job on gen 2 batch 2 (created: 0, status: "blocked")
    const { jobId: blockedJobId } = await clinicalEnrichment.enqueueClinicalEnrichment({
      vaultRoot,
      manifestPath: gen2[2]!.manifestPath,
      manifestSha256: gen2[2]!.manifestSha256,
      keptAttachments: gen2[2]!.keptDocumentAttachments,
    });
    // Drive or finish job into terminal "blocked" with 0 created
    const jobFilePath = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment", `${blockedJobId}.json`);
    const jobJson = JSON.parse(await readFile(jobFilePath, "utf8"));
    jobJson.status = "blocked";
    jobJson.counts.held = 1;
    jobJson.reason = "Some clinical document records require review.";
    await writeFile(jobFilePath, JSON.stringify(jobJson, null, 2));
    // Compact pending.json via readNextClinicalEnrichment
    await clinicalEnrichment.readNextClinicalEnrichment({ vaultRoot, jobId: blockedJobId });
    expect((await clinicalEnrichment.readClinicalEnrichmentStatus({ vaultRoot, jobId: blockedJobId })).status).toBe("blocked");

    // Gen 3: empty bounded window + whole slice
    await importBatchedRun({
      vaultRoot,
      runId: "run_gen_3",
      generation: 3,
      fetchedAt: "2026-12-03T01:00:00.000Z",
      pages: [
        { slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) },
        { slice: vitalsBoundedSlice("2026-12-03"), content: searchBundle([]) },
      ],
    });

    // Gen 7 baseline (>= cutoff) with repeat-evidence locators
    await importBatchedRun({
      vaultRoot,
      runId: "run_gen_7",
      generation: 7,
      fetchedAt: "2026-12-07T01:00:00.000Z",
      pages: [
        { slice: OBS_SLICE_WHOLE, content: searchBundle([lab]), rememberLocator: true },
        { slice: VITALS_SLICE_WHOLE, content: searchBundle([vital]), rememberLocator: true },
        {
          slice: DOC_SUMMARY_SLICE_WHOLE,
          content: searchBundle([docSummary, docHeld]),
          attachments: [
            { resourceType: "DocumentReference", resourceId: "doc-sum-1", mediaType: "application/xml", bytes: summaryGen7 },
            { resourceType: "DocumentReference", resourceId: "doc-held-1", mediaType: "application/pdf", unavailableErrorCode: "provider_unavailable" },
          ],
          rememberLocator: true,
        },
      ],
    });

    // Snapshot an untouched control copy BEFORE cleanup
    const controlVault = await mkdtemp(path.join(tmpdir(), "murph-clinical-control-"));
    tempRoots.push(controlVault);
    await cp(vaultRoot, controlVault, { recursive: true });

    const classification = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(classification.cutoffIso).toBe(CLINICAL_DUPLICATE_CLEANUP_CUTOFF_ISO);
    expect(classification.eligibleRuns.map((run) => run.runId).sort()).toEqual(["run_gen_2", "run_gen_3"]);
    expect(classification.permanentVetoes.find((v) => v.runId === "run_gen_1")?.reason).toBe("durable_effects");
    expect(classification.deferredRuns).toEqual([]);

    for (const eligible of classification.eligibleRuns) {
      const res = await executeClinicalDuplicateRunCleanup({
        vaultRoot,
        run: eligible,
      });
      expect(res.deletedFileCount).toBe(eligible.fileCount);
    }
    await pruneEmptyClinicalDuplicateBatchDirectories(vaultRoot);

    // Gen 2 and Gen 3 raw dirs and receipt shards are gone; Gen 1 and Gen 7 remain.
    const remainingDirs = (await readdir(path.join(vaultRoot, "raw/clinical/fhir", CONNECTION_1))).sort();
    expect(remainingDirs.some((name) => name.startsWith("run_gen_2"))).toBe(false);
    expect(remainingDirs.some((name) => name.startsWith("run_gen_3"))).toBe(false);
    expect(remainingDirs.some((name) => name.startsWith("run_gen_1"))).toBe(true);
    expect(remainingDirs.some((name) => name.startsWith("run_gen_7"))).toBe(true);
    await expect(stat(path.join(vaultRoot, "ledger/clinical-change-receipts", `${clinicalChangeRunRef("run_gen_2")}.jsonl`))).rejects.toThrow();
    await expect(stat(path.join(vaultRoot, "ledger/clinical-change-receipts", `${clinicalChangeRunRef("run_gen_3")}.jsonl`))).rejects.toThrow();

    // Terminal blocked job JSON still exists on disk and status reads cleanly.
    expect((await clinicalEnrichment.readClinicalEnrichmentStatus({ vaultRoot, jobId: blockedJobId })).status).toBe("blocked");

    // Full vault validation & parity with untouched control
    await assertCleanVaultParity(vaultRoot, controlVault);

    // Next same-slice repeat checks cleanly via repeat-evidence (0 raw files published)
    const repeated = await checkRepeatedClinicalPage(
      {
        vaultRoot,
        connectionId: CONNECTION_1,
        retrievalJobId: "run_gen_8-batch-0",
        retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
        evidenceRepresentation: "original-json-v1",
        sourceSystem: "epic-fhir",
        fhirBaseUrlHash: BASE_URL_HASH_1,
        patientIdHash: PATIENT_HASH_1,
        fetchedAt: "2026-12-08T01:00:00.000Z",
        generation: 8,
        requestedScopes: ["patient/Observation.read", "patient/DocumentReference.read", "offline_access"],
        grantedScopes: ["patient/Observation.read", "patient/DocumentReference.read", "offline_access"],
        retrievalSlices: [OBS_SLICE_WHOLE],
        completedRetrievalSlices: [],
        batch: { runId: "run_gen_8", index: 0 },
        pages: [{ queryScopeId: OBS_SLICE_WHOLE.queryScopeId, sliceId: OBS_SLICE_WHOLE.sliceId, resourceType: "Observation", content: searchBundle([lab]) }],
        assertCurrent: async () => {},
      },
      0,
    );
    expect(repeated).not.toBeNull();
    expect(repeated!.counts.rawFileCount).toBe(0);

    // Later Apple Health import pairs cleanly against surviving keeper bindings
    const appleBody = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      enrollmentId: randomUUID(),
      batchId: randomUUID(),
      clinicalType: "vitalSignRecord",
      chart: {
        sourceBundleHash: "c".repeat(64),
        fhirBaseUrlHash: BASE_URL_HASH_1,
        patientIdHash: PATIENT_HASH_1,
      },
      records: [{ release: "R4", resourceJson: JSON.stringify(vital) }],
    }));
    const appleResult = await importAppleHealthClinicalBatch({
      vaultRoot,
      body: appleBody,
      acceptedAt: "2026-12-08T02:00:00.000Z",
      assertCurrent: async () => {},
    });
    expect(appleResult.r4).toBe(1);
    expect(appleResult.snapshot?.receipt.witnesses?.length).toBe(1);

    // Runtime subdir attribution returns aggregate counts without leaking names
    const subdirCounts = await countClinicalRecordsRuntimeSubdirs(vaultRoot);
    expect(subdirCounts.enrichmentJobs).toBeGreaterThanOrEqual(1);
    expect(subdirCounts.repeatEvidence).toBeGreaterThanOrEqual(1);
  });
});

describe("clinical duplicate raw cleanup — full veto and deferral suite", () => {
  it("vetoes non-empty invalidatedFacets and retractions", async () => {
    const vaultRoot = await createVault();
    const lab = labObservation();
    await setupBaselineWithCandidate(
      vaultRoot,
      [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
      [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
    );

    const shardPath = path.join(vaultRoot, "ledger/clinical-change-receipts", `${clinicalChangeRunRef("run_gen_2")}.jsonl`);
    const originalLine = await readFile(shardPath, "utf8");
    const row = JSON.parse(originalLine.trim());

    // 1. Non-empty invalidatedFacets
    await writeFile(shardPath, `${JSON.stringify({ ...row, invalidatedFacets: [{ eventId: "evt_inv_1", revision: 2 }] })}\n`);
    let cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.eligibleRuns).toHaveLength(0);
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("durable_effects");

    // 2. Retraction in presentation (bookkeeping retractedCount > 0 with empty changes)
    await writeFile(shardPath, `${JSON.stringify({ ...row, presentation: { ...row.presentation, retractedCount: 1 } })}\n`);
    cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.eligibleRuns).toHaveLength(0);
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("durable_effects");

    // 3. Retraction in changes
    await writeFile(
      shardPath,
      `${JSON.stringify({
        ...row,
        changes: [{ action: "retracted", eventId: "evt_ret_1", revision: 2, externalRef: { system: "epic-fhir-test", resourceType: "observation", resourceId: "obs-lab-1" } }],
      })}\n`,
    );
    cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.eligibleRuns).toHaveLength(0);
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("durable_effects");
  });

  it("vetoes archived (.jsonl.gz) and deleted event rawRefs pointing into a candidate", async () => {
    const vaultRoot = await createVault();
    const lab1 = labObservation("obs-1", 100, "2026-06-01T10:00:00.000Z");
    const lab2 = labObservation("obs-2", 200, "2026-06-02T10:00:00.000Z");

    await importBatchedRun({
      vaultRoot,
      runId: "run_gen_1",
      generation: 1,
      fetchedAt: "2026-12-01T01:00:00.000Z",
      pages: [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab1]) }],
    });
    // Gen 2 introduces lab2 (so event rawRef points into run_gen_2), then member deletes lab2 and archives shard
    await importBatchedRun({
      vaultRoot,
      runId: "run_gen_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      pages: [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab1, lab2]) }],
    });
    await importBatchedRun({
      vaultRoot,
      runId: "run_gen_7",
      generation: 7,
      fetchedAt: "2026-12-07T01:00:00.000Z",
      pages: [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab1, lab2]), rememberLocator: true }],
    });

    const lab2Event = await findEventByExternalRef({
      vaultRoot,
      system: `epic-fhir-${BASE_URL_HASH_1}-${PATIENT_HASH_1}`,
      resourceType: "observation",
      resourceId: "obs-2",
    });
    expect(lab2Event).not.toBeNull();
    await deleteEvent({ vaultRoot, eventId: lab2Event!.id });

    // Even if gen 2's shard were zero-effect, the deleted event record pins run_gen_2
    const shardPath = path.join(vaultRoot, "ledger/clinical-change-receipts", `${clinicalChangeRunRef("run_gen_2")}.jsonl`);
    const row = JSON.parse((await readFile(shardPath, "utf8")).trim());
    await writeFile(
      shardPath,
      `${JSON.stringify({ ...row, changes: [], presentation: { ...row.presentation, createdCount: 0, visibleChanges: [] } })}\n`,
    );

    let cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("event_raw_ref_pinned");

    // Archive closed event shards (.jsonl -> .jsonl.gz) and confirm the archived rawRef still vetoes!
    await archiveClosedEventLedgerShards({ vaultRoot, now: new Date("2027-02-01T00:00:00.000Z") });
    cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("event_raw_ref_pinned");
  });

  it("vetoes Apple witness into candidate and repeat-evidence locator pointing into candidate", async () => {
    const vaultRoot = await createVault();
    const vital = vitalObservation();
    const { gen2 } = await setupBaselineWithCandidate(
      vaultRoot,
      [{ slice: VITALS_SLICE_WHOLE, content: searchBundle([vital]) }],
      [{ slice: VITALS_SLICE_WHOLE, content: searchBundle([vital]) }],
    );

    // 1. Repeat-evidence locator pointing into run_gen_2
    const repeatDir = path.join(vaultRoot, ".runtime/operations/clinical-records/repeat-evidence");
    const repeatFiles = await readdir(repeatDir);
    const repeatFilePath = path.join(repeatDir, repeatFiles[0]!);
    const originalRepeat = await readFile(repeatFilePath, "utf8");
    await writeFile(
      repeatFilePath,
      JSON.stringify({
        schema: "murph.clinical-repeat-evidence.v1",
        pages: [{ manifestPath: gen2[0]!.manifestPath, sha256: gen2[0]!.manifestSha256, generation: 2 }],
      }),
    );
    let cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("locator_pinned");
    await writeFile(repeatFilePath, originalRepeat);

    // 2. Apple witness pointing into run_gen_2 (in an Apple receipt shard)
    const gen2Shard = JSON.parse(
      (await readFile(path.join(vaultRoot, "ledger/clinical-change-receipts", `${clinicalChangeRunRef("run_gen_2")}.jsonl`), "utf8")).trim(),
    );
    const directLocator = { ...gen2Shard.binding, ...gen2Shard.binding.parents[0] };
    const appleRunId = "apple-witness-run-1";
    const appleLocator = {
      ...directLocator,
      sourceSystem: "apple-health-fhir",
      connectionId: `apple-health-${"e".repeat(64)}`,
      manifestPath: `raw/clinical/fhir/apple-health-${"e".repeat(64)}/${appleRunId}/manifest.json`,
      rawRef: `raw/clinical/fhir/apple-health-${"e".repeat(64)}/${appleRunId}/vitalSignRecord/Observation/Observation/page-0001.json`,
    };
    await writeFile(
      path.join(vaultRoot, "ledger/clinical-change-receipts", `${clinicalChangeRunRef(appleRunId)}.jsonl`),
      `${JSON.stringify({
        schema: "murph.clinical-change-receipt.v1",
        identity: {
          connectionId: appleLocator.connectionId,
          runId: appleRunId,
          unit: { kind: "retrieval", batch: 0 },
          inputDigest: sha256("apple-witness"),
        },
        witnesses: [{ direct: directLocator, apple: appleLocator }],
        changes: [],
      })}\n`,
    );
    cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("witness_pinned");
  });

  it("vetoes bounded-window resource absent from keepers, unidentified, duplicate-identity, ambiguous JSON, OperationOutcome, Bundle extension, fullUrl/issuer diff, numeric lexeme diff, and CarePlan queryFingerprint mismatch", async () => {
    const vital1 = vitalObservation("obs-v1", 172);
    const vitalExtra = vitalObservation("obs-v2", 180);

    // Helper that creates a fresh vault with gen1/gen7 holding [vital1] and gen2 holding a custom bounded-window content
    const checkWindowVeto = async (
      gen2Content: string,
      expectedReason: "slice_not_covered" | "bounded_window_unverifiable",
      opts?: { sliceOverride?: ClinicalFhirRetrievalSlice },
    ) => {
      const vaultRoot = await createVault();
      await importBatchedRun({
        vaultRoot,
        runId: "run_gen_1",
        generation: 1,
        fetchedAt: "2026-12-01T01:00:00.000Z",
        pages: [{ slice: VITALS_SLICE_WHOLE, content: searchBundle([vital1], { fullUrlPrefix: "https://issuer-a.example/fhir" }) }],
      });
      await importBatchedRun({
        vaultRoot,
        runId: "run_gen_7",
        generation: 7,
        fetchedAt: "2026-12-07T01:00:00.000Z",
        pages: [{ slice: VITALS_SLICE_WHOLE, content: searchBundle([vital1], { fullUrlPrefix: "https://issuer-a.example/fhir" }), rememberLocator: true }],
      });
      // Write run_gen_2 directly (or via import) and force zero-effect shard if needed
      const slice = opts?.sliceOverride ?? vitalsBoundedSlice("2026-12-02");
      const batchDir = `raw/clinical/fhir/${CONNECTION_1}/run_gen_2-batch-0`;
      const pageRel = `${slice.queryScopeId}/${slice.sliceId}/${slice.resourceType}/page-0001.json`;
      await mkdir(path.join(vaultRoot, batchDir, path.posix.dirname(pageRel)), { recursive: true });
      await writeFile(path.join(vaultRoot, batchDir, pageRel), gen2Content, "utf8");
      const manifest = {
        schemaVersion: "murph.clinical-raw-manifest.v3",
        kind: "clinical_fhir_retrieval",
        connectionId: CONNECTION_1,
        retrievalJobId: "run_gen_2-batch-0",
        sourceSystem: "epic-fhir",
        fhirBaseUrlHash: BASE_URL_HASH_1,
        patientIdHash: PATIENT_HASH_1,
        fetchedAt: "2026-12-02T01:00:00.000Z",
        retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
        batch: { runId: "run_gen_2", index: 0 },
        requestedScopes: ["patient/Observation.read", "patient/DocumentReference.read", "offline_access"],
        grantedScopes: ["patient/Observation.read", "patient/DocumentReference.read", "offline_access"],
        retrievalSlices: [slice],
        completedRetrievalSlices: [],
        resourceFiles: [
          {
            queryScopeId: slice.queryScopeId,
            sliceId: slice.sliceId,
            resourceType: slice.resourceType,
            relativePath: pageRel,
            count: 0,
            sha256: sha256(gen2Content),
          },
        ],
      };
      const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
      const manifestSha = sha256(manifestText);
      const manifestPath = `${batchDir}/manifest.json`;
      await writeFile(path.join(vaultRoot, manifestPath), manifestText, "utf8");
      await writeFile(
        path.join(vaultRoot, "ledger/clinical-change-receipts", `${clinicalChangeRunRef("run_gen_2")}.jsonl`),
        `${JSON.stringify({
          schema: "murph.clinical-change-receipt.v1",
          identity: {
            connectionId: CONNECTION_1,
            runId: "run_gen_2",
            unit: { kind: "retrieval", batch: 0, generation: 2 },
            inputDigest: sha256(JSON.stringify([manifestSha, []])),
          },
          binding: {
            representation: "original-json-v1",
            sourceSystem: "epic-fhir",
            connectionId: CONNECTION_1,
            fhirBaseUrlHash: BASE_URL_HASH_1,
            patientIdHash: PATIENT_HASH_1,
            manifestPath,
            manifestSha256: manifestSha,
            parents: [],
          },
          presentation: { createdCount: 0, supersededCount: 0, retractedCount: 0, labResultCount: 0, reviewDecisionCount: 0, visibleChanges: [] },
          changes: [],
        })}\n`,
      );
      const cls = await classifyClinicalDuplicateRuns({ vaultRoot });
      expect(cls.eligibleRuns).toHaveLength(0);
      expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe(expectedReason);
    };

    // Window resource absent from keepers
    await checkWindowVeto(searchBundle([vitalExtra], { fullUrlPrefix: "https://issuer-a.example/fhir" }), "slice_not_covered");
    // Unidentified resource
    await checkWindowVeto(searchBundle([{ resourceType: "Observation", status: "final" }]), "bounded_window_unverifiable");
    // Duplicate identity
    await checkWindowVeto(searchBundle([vital1, vital1]), "bounded_window_unverifiable");
    // Ambiguous JSON (duplicate key)
    await checkWindowVeto(
      '{"resourceType":"Bundle","type":"searchset","entry":[{"resource":{"resourceType":"Observation","id":"obs-v1","v":1,"\\u0076":2}}]}',
      "bounded_window_unverifiable",
    );
    // OperationOutcome
    await checkWindowVeto(searchBundle([{ resourceType: "OperationOutcome", id: "oo-1", issue: [] }]), "bounded_window_unverifiable");
    // Bundle extension
    await checkWindowVeto(searchBundle([vital1], { extra: { extension: [{ url: "https://example.test/e", valueString: "1" }] } }), "bounded_window_unverifiable");
    // fullUrl / issuer difference
    await checkWindowVeto(searchBundle([vital1], { fullUrlPrefix: "https://issuer-b.example/fhir" }), "slice_not_covered");
    // Numeric lexeme difference (172.0 vs 172)
    await checkWindowVeto(
      searchBundle([vital1], { fullUrlPrefix: "https://issuer-a.example/fhir" }).replace('"value":172', '"value":172.0'),
      "slice_not_covered",
    );
    // CarePlan queryFingerprint mismatch (legacy vs corrected CarePlan)
    const cpVault = await createVault();
    await importBatchedRun({
      vaultRoot: cpVault,
      runId: "run_gen_1",
      generation: 1,
      fetchedAt: "2026-12-01T01:00:00.000Z",
      pages: [{ slice: CAREPLAN_SLICE_WHOLE_CORRECTED, content: searchBundle([]) }],
    });
    await importBatchedRun({
      vaultRoot: cpVault,
      runId: "run_gen_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      pages: [{ slice: CAREPLAN_SLICE_WHOLE_LEGACY, content: searchBundle([]) }],
    });
    await importBatchedRun({
      vaultRoot: cpVault,
      runId: "run_gen_7",
      generation: 7,
      fetchedAt: "2026-12-07T01:00:00.000Z",
      pages: [{ slice: CAREPLAN_SLICE_WHOLE_CORRECTED, content: searchBundle([]), rememberLocator: true }],
    });
    const cpCls = await classifyClinicalDuplicateRuns({ vaultRoot: cpVault });
    expect(cpCls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("slice_not_covered");
  });

  it("vetoes changed attachment bytes and sidecar-bearing keepers", async () => {
    // 1. Changed attachment byte in non-summary document (same extracted text so Core accepts it as zero-effect,
    //    but different raw bytes on a non-summary scope so cleanup must veto it!)
    const vaultRoot = await createVault();
    const doc = documentReference("doc-note-1", "text/html", { lastUpdated: "2026-06-01T10:00:00.000Z" });
    const htmlA = Buffer.from("<html><body><p>Note version</p><!-- copy A --></body></html>");
    const htmlB = Buffer.from("<html><body><p>Note version</p><!-- copy B --></body></html>");
    await setupBaselineWithCandidate(
      vaultRoot,
      [{ slice: DOC_CLINICAL_NOTE_SLICE_WHOLE, content: searchBundle([doc]), attachments: [{ resourceType: "DocumentReference", resourceId: "doc-note-1", mediaType: "text/html", bytes: htmlB }] }],
      [{ slice: DOC_CLINICAL_NOTE_SLICE_WHOLE, content: searchBundle([doc]), attachments: [{ resourceType: "DocumentReference", resourceId: "doc-note-1", mediaType: "text/html", bytes: htmlA }] }],
    );
    let cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("attachment_not_covered");

    // 2. Sidecar-bearing (.storage.json) keeper is excluded from byte proofs!
    const sidecarVault = await createVault();
    const imgBytes = Buffer.from("synthetic-image-payload-0123456789".repeat(20));
    const imgSha = sha256(imgBytes);
    const htmlWithImg = Buffer.from(
      `<html><body><p>Clinical text</p><img src="data:image/png;base64,${imgBytes.toString("base64")}"/></body></html>`,
    );
    const { gen1, gen7 } = await setupBaselineWithCandidate(
      sidecarVault,
      [{ slice: DOC_CLINICAL_NOTE_SLICE_WHOLE, content: searchBundle([doc]), attachments: [{ resourceType: "DocumentReference", resourceId: "doc-note-1", mediaType: "text/html", bytes: htmlWithImg }] }],
      [{ slice: DOC_CLINICAL_NOTE_SLICE_WHOLE, content: searchBundle([doc]), attachments: [{ resourceType: "DocumentReference", resourceId: "doc-note-1", mediaType: "text/html", bytes: htmlWithImg }] }],
    );
    const attRel = `attachments/${sha256(htmlWithImg)}.bin`;
    // Minimize BOTH gen1 and gen7 keepers so ONLY sidecar-bearing keepers exist
    await minimizeClinicalDocumentImages({
      vaultRoot: sidecarVault,
      manifestPath: gen1[0]!.manifestPath,
      manifestSha256: gen1[0]!.manifestSha256,
      attachmentRelativePath: attRel,
      reviewedImageSha256s: [imgSha],
    });
    await minimizeClinicalDocumentImages({
      vaultRoot: sidecarVault,
      manifestPath: gen7[0]!.manifestPath,
      manifestSha256: gen7[0]!.manifestSha256,
      attachmentRelativePath: attRel,
      reviewedImageSha256s: [imgSha],
    });
    cls = await classifyClinicalDuplicateRuns({ vaultRoot: sidecarVault });
    expect(cls.eligibleRuns).toHaveLength(0);
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("slice_not_covered");
  });

  it("defers on active checkpoint, retrieval-resume prefix, pending enrichment job, external mailbox/cron deferral, and unsuperseded latest generation", async () => {
    const vaultRoot = await createVault();
    const lab = labObservation();
    const doc = documentReference("doc-1", "text/html", { lastUpdated: "2026-06-01T10:00:00.000Z" });
    const html = Buffer.from("<html><body><p>Synthetic</p></body></html>");
    const { gen2 } = await setupBaselineWithCandidate(
      vaultRoot,
      [
        { slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) },
        { slice: DOC_CLINICAL_NOTE_SLICE_WHOLE, content: searchBundle([doc]), attachments: [{ resourceType: "DocumentReference", resourceId: "doc-1", mediaType: "text/html", bytes: html }] },
      ],
      [
        { slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) },
        { slice: DOC_CLINICAL_NOTE_SLICE_WHOLE, content: searchBundle([doc]), attachments: [{ resourceType: "DocumentReference", resourceId: "doc-1", mediaType: "text/html", bytes: html }] },
      ],
    );

    // 1. Active v4 retrieval checkpoint
    await writeClinicalFhirRetrievalCheckpoint({
      vaultRoot,
      identity: {
        connectionId: CONNECTION_1,
        fetchedAt: "2026-12-08T01:00:00.000Z",
        fhirBaseUrlHash: BASE_URL_HASH_1,
        generation: 8,
        grantedScopes: ["patient/Observation.read"],
        patientIdHash: PATIENT_HASH_1,
        requestedScopes: ["patient/Observation.read"],
        retrievalJobId: "run_gen_8",
        retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
        retrievalSlices: [OBS_SLICE_WHOLE],
        runId: "run_gen_8",
        sourceSystem: "epic-fhir",
      },
      checkpoint: {
        batchIndex: 0,
        importedCounts: { createdCount: 0, executableDecisionCount: 0, labResultCount: 0, rawFileCount: 0, retractedCount: 0, reviewDecisionCount: 0, skippedExistingCount: 0, supersededCount: 0, incompleteRevisionCount: 0 },
        attachments: [],
        documentAttachments: [],
        pendingDocuments: [],
        authorizationRequired: false,
        completedRetrievalSlices: [],
        currentResourceIndex: 0,
        cursor: null,
        errors: [],
        pageFetchCount: 0,
        pages: [],
        resourcePageStartIndex: 0,
        seenCursors: [],
        seenPageUrlHashes: [],
        successfulPageCount: 0,
        totalBodyBytes: 0,
        totalResourceCount: 0,
      },
    });
    let cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.deferredRuns.find((d) => d.runId === "run_gen_2")?.reason).toBe("active_retrieval_checkpoint");
    const cpFiles = (await readdir(path.join(vaultRoot, ".runtime/operations/clinical-records"))).filter((f) => f.endsWith(".json"));
    for (const f of cpFiles) await rm(path.join(vaultRoot, ".runtime/operations/clinical-records", f));

    // 2. Active retrieval-resume prefix
    const prefixDir = path.join(vaultRoot, ".runtime/operations/clinical-records/retrieval-resume", sha256(CONNECTION_1), "prefix");
    await mkdir(prefixDir, { recursive: true });
    await writeFile(path.join(prefixDir, "progress.json"), '{"schema":"clinical-retrieval-prefix.v1"}');
    cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.deferredRuns.find((d) => d.runId === "run_gen_2")?.reason).toBe("active_retrieval_prefix");
    await rm(prefixDir, { recursive: true, force: true });

    // 3. Pending enrichment job
    await clinicalEnrichment.enqueueClinicalEnrichment({
      vaultRoot,
      manifestPath: gen2[1]!.manifestPath,
      manifestSha256: gen2[1]!.manifestSha256,
    });
    cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.deferredRuns.find((d) => d.runId === "run_gen_2")?.reason).toBe("pending_enrichment_job");
    // Remove enrichment pending state so we can test external deferrals
    await rm(path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment"), { recursive: true, force: true });

    // 4. External deferral (mailbox / cron / outbox)
    cls = await classifyClinicalDuplicateRuns({
      vaultRoot,
      readExternalDeferrals: async () => ({ deferredRunIds: new Set(["run_gen_2"]) }),
    });
    expect(cls.deferredRuns.find((d) => d.runId === "run_gen_2")?.reason).toBe("pending_external_work");

    // 5. Unsuperseded latest generation
    const unsupVault = await createVault();
    await importBatchedRun({
      vaultRoot: unsupVault,
      runId: "run_gen_1",
      generation: 1,
      fetchedAt: "2026-12-01T01:00:00.000Z",
      pages: [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
    });
    await importBatchedRun({
      vaultRoot: unsupVault,
      runId: "run_gen_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      pages: [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
    });
    const unsupCls = await classifyClinicalDuplicateRuns({ vaultRoot: unsupVault });
    expect(unsupCls.deferredRuns.find((d) => d.runId === "run_gen_2")?.reason).toBe("not_yet_superseded");
  });

  it("vetoes extra files inside candidate batch dir, external batch.previous link, and uncovered binding parents", async () => {
    const lab = labObservation();

    // 1. Extra file inside candidate batch dir
    const extraVault = await createVault();
    await setupBaselineWithCandidate(
      extraVault,
      [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
      [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
    );
    await writeFile(path.join(extraVault, "raw/clinical/fhir", CONNECTION_1, "run_gen_2-batch-0/extra.txt"), "stray");
    let cls = await classifyClinicalDuplicateRuns({ vaultRoot: extraVault });
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("invalid_run_shape");

    // 2. External batch.previous pointing into candidate
    const prevVault = await createVault();
    const { gen2 } = await setupBaselineWithCandidate(
      prevVault,
      [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
      [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
    );
    const extDir = path.join(prevVault, "raw/clinical/fhir", CONNECTION_1, "run_ext-batch-1");
    const extPageContent = searchBundle([lab]);
    const extPageRel = `${OBS_SLICE_WHOLE.queryScopeId}/${OBS_SLICE_WHOLE.sliceId}/Observation/page-0001.json`;
    await mkdir(path.join(extDir, path.posix.dirname(extPageRel)), { recursive: true });
    await writeFile(path.join(extDir, extPageRel), extPageContent, "utf8");
    await writeFile(
      path.join(extDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: "murph.clinical-raw-manifest.v3",
        kind: "clinical_fhir_retrieval",
        connectionId: CONNECTION_1,
        retrievalJobId: "run_ext-batch-1",
        sourceSystem: "epic-fhir",
        fhirBaseUrlHash: BASE_URL_HASH_1,
        patientIdHash: PATIENT_HASH_1,
        fetchedAt: "2026-12-07T02:00:00.000Z",
        retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
        batch: {
          runId: "run_ext",
          index: 1,
          previous: { manifestPath: gen2[0]!.manifestPath, sha256: gen2[0]!.manifestSha256 },
        },
        requestedScopes: ["patient/Observation.read"],
        grantedScopes: ["patient/Observation.read"],
        retrievalSlices: [OBS_SLICE_WHOLE],
        completedRetrievalSlices: [],
        resourceFiles: [
          {
            queryScopeId: OBS_SLICE_WHOLE.queryScopeId,
            sliceId: OBS_SLICE_WHOLE.sliceId,
            resourceType: "Observation",
            relativePath: extPageRel,
            count: 1,
            sha256: sha256(extPageContent),
          },
        ],
      }),
    );
    cls = await classifyClinicalDuplicateRuns({ vaultRoot: prevVault });
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("external_predecessor_pinned");

    // 3. Uncovered binding parent (surviving keepers have no receipt shard binding that parent)
    const bindVault = await createVault();
    await setupBaselineWithCandidate(
      bindVault,
      [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
      [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
    );
    // Remove binding parents from gen 1 and gen 7 shards so gen 2's binding parent is uncovered
    for (const runId of ["run_gen_1", "run_gen_7"]) {
      const shardFile = path.join(bindVault, "ledger/clinical-change-receipts", `${clinicalChangeRunRef(runId)}.jsonl`);
      const row = JSON.parse((await readFile(shardFile, "utf8")).trim());
      row.binding.parents = [];
      await writeFile(shardFile, `${JSON.stringify(row)}\n`);
    }
    cls = await classifyClinicalDuplicateRuns({ vaultRoot: bindVault });
    expect(cls.permanentVetoes.find((v) => v.runId === "run_gen_2")?.reason).toBe("binding_parent_uncovered");
  });

  it("sweeps leftover empty clinical batch dirs idempotently", async () => {
    const vaultRoot = await createVault();
    const emptyBatch = path.join(vaultRoot, "raw/clinical/fhir", CONNECTION_1, "run_old-batch-0/observation-labs/whole/Observation");
    await mkdir(emptyBatch, { recursive: true });
    expect(await pruneEmptyClinicalDuplicateBatchDirectories(vaultRoot)).toBe(1);
    expect(await pruneEmptyClinicalDuplicateBatchDirectories(vaultRoot)).toBe(0);
    await expect(stat(path.join(vaultRoot, "raw/clinical/fhir", CONNECTION_1, "run_old-batch-0"))).rejects.toThrow();
  });
});

describe("member-deletion fixture extended through duplicate cleanup (Disposition 2 accepted replay trade-off)", () => {
  it("retires the zero-effect duplicate shard after member deletion and documents that offline re-import of archived input loses replay protection", async () => {
    const vaultRoot = await createVault();
    // Retrieval-dated document (no meta.lastUpdated): version is derived from fetchedAt.
    const doc = documentReference("doc-member-del", "text/html");
    const html = Buffer.from("<html><body><p>Heart rate 70 bpm.</p></body></html>");
    const pageContent = searchBundle([doc]);
    const pageSpec: BatchPageSpec = {
      slice: DOC_CLINICAL_NOTE_SLICE_WHOLE,
      content: pageContent,
      attachments: [{ resourceType: "DocumentReference", resourceId: "doc-member-del", mediaType: "text/html", bytes: html }],
    };

    // Gen 1 creates the parent document note; Gen 2 & Gen 7 keep Gen 1's unchanged revision (0 durable effects).
    await setupBaselineWithCandidate(vaultRoot, [pageSpec], [pageSpec]);

    const parentEvent = await findEventByExternalRef({
      vaultRoot,
      system: `epic-fhir-${BASE_URL_HASH_1}-${PATIENT_HASH_1}`,
      resourceType: "document-reference",
      resourceId: "doc-member-del",
    });
    expect(parentEvent).not.toBeNull();
    // Member deletes the parent document note.
    await deleteEvent({ vaultRoot, eventId: parentEvent!.id });

    // Before cleanup: offline replay of archived Gen 2 input hits Gen 2's receipt shard and stays a no-op.
    const replayBeforeCleanup = await importBatchedRun({
      vaultRoot,
      runId: "run_gen_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      pages: [pageSpec],
    });
    expect(replayBeforeCleanup[0]!.canonical.applied).toBe(false);
    expect(replayBeforeCleanup[0]!.canonical.createdCount).toBe(0);

    // Cleanup retires Gen 2 (both raw batch and zero-effect receipt shard). Gen 1 stays pinned by deleted event rawRef; Gen 7 stays >= cutoff.
    const cls = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(cls.eligibleRuns.map((r) => r.runId)).toEqual(["run_gen_2"]);
    const cleaned = await executeClinicalDuplicateRunCleanup({ vaultRoot, run: cls.eligibleRuns[0]! });
    expect(cleaned.deletedFileCount).toBe(cls.eligibleRuns[0]!.fileCount);
    expect((await validateVault({ vaultRoot })).valid).toBe(true);

    // Documented Disposition 2 trade-off: with Gen 2's shard deleted, offline re-import of archived Gen 2
    // retrieval-dated input sees no receipt and no live matching event, so it can recreate the deleted record.
    // Hosted retrieval prevents this because Web fences stale generations.
    const offlineReplayAfterCleanup = await importBatchedRun({
      vaultRoot,
      runId: "run_gen_2",
      generation: 2,
      fetchedAt: "2026-12-02T01:00:00.000Z",
      pages: [pageSpec],
    });
    expect(offlineReplayAfterCleanup[0]!.canonical.applied).toBe(true);
    expect(offlineReplayAfterCleanup[0]!.canonical.createdCount).toBe(1);
  });
});

describe("Fix 1 cost & robustness: prompt abort/yield and O(run) locked recheck", () => {
  it("aborts promptly mid-keeper-index on AbortSignal and shouldYield without reading remaining keeper pages", async () => {
    const vaultRoot = await createVault();
    const lab = labObservation();
    const vital = vitalObservation("obs-v1", 172, "2026-06-01T10:00:00.000Z");
    const doc = documentReference("doc-1", "text/html", { lastUpdated: "2026-06-01T10:00:00.000Z" });
    const html = Buffer.from("<html><body><p>Synthetic clinical note.</p></body></html>");
    const pages: BatchPageSpec[] = [
      { slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) },
      { slice: VITALS_SLICE_WHOLE, content: searchBundle([vital]) },
      {
        slice: DOC_CLINICAL_NOTE_SLICE_WHOLE,
        content: searchBundle([doc]),
        attachments: [{ resourceType: "DocumentReference", resourceId: "doc-1", mediaType: "text/html", bytes: html }],
      },
    ];
    await setupBaselineWithCandidate(vaultRoot, pages, pages);

    // 1. AbortSignal fired on the very first keeper page read during buildPermanentKeeperIndex.
    const abortController = new AbortController();
    const keeperPagesRead: string[] = [];
    fsSpy.onReadPath = (filePath) => {
      if (
        (filePath.includes("/run_gen_1-batch-") || filePath.includes("/run_gen_7-batch-"))
        && /\/page-\d+\.json$/u.test(filePath)
      ) {
        keeperPagesRead.push(filePath);
        abortController.abort(new Error("mid-keeper-index abort"));
      }
    };
    await expect(
      classifyClinicalDuplicateRuns({ vaultRoot, signal: abortController.signal }),
    ).rejects.toThrow("mid-keeper-index abort");
    // Stopped immediately after the first keeper page read rather than scanning all 6 keeper pages!
    expect(keeperPagesRead.length).toBe(1);

    // 2. Cooperative shouldYield fired mid-keeper-index throws ClinicalDuplicateCleanupYieldedError.
    let shouldYieldNow = false;
    const yieldedPagesRead: string[] = [];
    fsSpy.onReadPath = (filePath) => {
      if (
        (filePath.includes("/run_gen_1-batch-") || filePath.includes("/run_gen_7-batch-"))
        && /\/page-\d+\.json$/u.test(filePath)
      ) {
        yieldedPagesRead.push(filePath);
        shouldYieldNow = true;
      }
    };
    await expect(
      classifyClinicalDuplicateRuns({ vaultRoot, shouldYield: () => shouldYieldNow }),
    ).rejects.toBeInstanceOf(ClinicalDuplicateCleanupYieldedError);
    expect(yieldedPagesRead.length).toBe(1);
  });

  it("rechecks classified runs once under the locks without re-reading keeper pages or attachments while still enforcing pins, deferrals, and preimage hashes", async () => {
    const vaultRoot = await createVault();
    const lab = labObservation();
    const doc = documentReference("doc-recheck-1", "text/html", { lastUpdated: "2026-06-01T10:00:00.000Z" });
    const html = Buffer.from("<html><body><p>Synthetic clinical note for recheck.</p></body></html>");
    const pages: BatchPageSpec[] = [
      { slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) },
      {
        slice: DOC_CLINICAL_NOTE_SLICE_WHOLE,
        content: searchBundle([doc]),
        attachments: [{ resourceType: "DocumentReference", resourceId: "doc-recheck-1", mediaType: "text/html", bytes: html }],
      },
    ];
    await importBatchedRun({ vaultRoot, runId: "run_gen_1", generation: 1, fetchedAt: "2026-12-01T01:00:00.000Z", pages });
    const gen2 = await importBatchedRun({ vaultRoot, runId: "run_gen_2", generation: 2, fetchedAt: "2026-12-02T01:00:00.000Z", pages });
    await importBatchedRun({ vaultRoot, runId: "run_gen_3", generation: 3, fetchedAt: "2026-12-03T01:00:00.000Z", pages });
    await importBatchedRun({
      vaultRoot,
      runId: "run_gen_7",
      generation: 7,
      fetchedAt: "2026-12-07T01:00:00.000Z",
      pages: pages.map((page) => ({ ...page, rememberLocator: true })),
    });

    const classification = await classifyClinicalDuplicateRuns({ vaultRoot });
    expect(classification.eligibleRuns.map((r) => r.runId)).toEqual(["run_gen_2", "run_gen_3"]);
    const verifiedGen2 = classification.eligibleRuns[0]!;
    const verifiedGen3 = classification.eligibleRuns[1]!;

    const keeperArtifactReads: string[] = [];
    const trackKeeperReads = () => {
      keeperArtifactReads.length = 0;
      fsSpy.onReadPath = (filePath) => {
        if (
          (filePath.includes("/run_gen_1-batch-") || filePath.includes("/run_gen_7-batch-"))
          && (/\/page-\d+\.json$/u.test(filePath) || filePath.includes("/attachments/"))
        ) {
          keeperArtifactReads.push(filePath);
        }
      };
    };

    // 1. A paused retrieval on another known connection defers only that connection.
    await importBatchedRun({
      vaultRoot,
      connectionId: "conn_synthetic_b",
      runId: "run_other_connection",
      generation: 1,
      fetchedAt: "2026-12-01T02:00:00.000Z",
      pages: [{ slice: OBS_SLICE_WHOLE, content: searchBundle([lab]) }],
    });
    const otherPrefix = path.join(
      vaultRoot,
      ".runtime/operations/clinical-records/retrieval-resume",
      createHash("sha256").update("conn_synthetic_b").digest("hex"),
      "prefix",
    );
    await mkdir(otherPrefix, { recursive: true });
    await writeFile(path.join(otherPrefix, "page-0001.json"), "{}");
    trackKeeperReads();
    expect(await recheckClinicalDuplicateRunsUnderLocks({ vaultRoot, classification })).toEqual(new Map());
    expect(keeperArtifactReads).toEqual([]);

    // 2. A newly enqueued pending enrichment job on gen 2 is caught by the recheck with 0 keeper reads.
    await clinicalEnrichment.enqueueClinicalEnrichment({
      vaultRoot,
      manifestPath: gen2[1]!.manifestPath,
      manifestSha256: gen2[1]!.manifestSha256,
    });
    trackKeeperReads();
    expect(await recheckClinicalDuplicateRunsUnderLocks({ vaultRoot, classification })).toEqual(
      new Map([[verifiedGen2.runRef, "pending_enrichment_job"]]),
    );
    expect(keeperArtifactReads).toEqual([]);
    await rm(path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment"), { recursive: true, force: true });

    // 3. A batch directory added to gen 2 after classification changes the run's shape.
    const gen2LastDir = verifiedGen2.batchDirs[verifiedGen2.batchDirs.length - 1]!;
    const addedDir = gen2LastDir.replace(/-batch-\d+$/u, "-batch-99");
    await cp(path.join(vaultRoot, gen2LastDir), path.join(vaultRoot, addedDir), { recursive: true });
    expect(await recheckClinicalDuplicateRunsUnderLocks({ vaultRoot, classification })).toEqual(
      new Map([[verifiedGen2.runRef, "invalid_run_shape"]]),
    );
    await rm(path.join(vaultRoot, addedDir), { recursive: true, force: true });

    // 4. A mutated candidate page preimage is caught before onCommitStart with 0 keeper reads.
    const gen2PageRel = Object.keys(verifiedGen2.expectedSha256ByPath).find((rel) => rel.endsWith("/page-0001.json"))!;
    const gen2PageAbs = path.join(vaultRoot, gen2PageRel);
    const originalPageBytes = await readFile(gen2PageAbs);
    await writeFile(gen2PageAbs, Buffer.concat([originalPageBytes, Buffer.from(" ")]));
    let commitStarted = false;
    trackKeeperReads();
    await expect(
      executeClinicalDuplicateRunCleanup({
        vaultRoot,
        run: verifiedGen2,
        onCommitStart: () => {
          commitStarted = true;
        },
      }),
    ).rejects.toThrow("Clinical raw preimage changed before cleanup commit.");
    expect(commitStarted).toBe(false);
    expect(keeperArtifactReads).toEqual([]);
    await writeFile(gen2PageAbs, originalPageBytes);

    // 5. Retiring both gen 2 and gen 3 from this pass's classification succeeds with 0 keeper page/attachment reads.
    trackKeeperReads();
    const res2 = await executeClinicalDuplicateRunCleanup({
      vaultRoot,
      run: verifiedGen2,
    });
    const res3 = await executeClinicalDuplicateRunCleanup({
      vaultRoot,
      run: verifiedGen3,
    });
    expect(res2.deletedFileCount).toBe(verifiedGen2.fileCount);
    expect(res3.deletedFileCount).toBe(verifiedGen3.fileCount);
    expect(keeperArtifactReads).toEqual([]);
    expect((await validateVault({ vaultRoot })).valid).toBe(true);
  });
});
