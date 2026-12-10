import { createHash, randomUUID } from "node:crypto";
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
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
  clinicalChangeRunRef,
  deleteEvent,
  initializeVault,
  listEventLedgerShardPaths,
  readClinicalPresentationAliases,
  readEventLedgerShardRecords,
  upsertEvent,
  validateVault,
} from "@murphai/core";
import { buildExportPack, listCanonicalEntities, listMetricPoints, readVaultTolerant } from "@murphai/query";
import { afterEach, describe, expect, it } from "vitest";

import {
  ClinicalDuplicateCleanupYieldedError,
  chunkClinicalRawRetirement,
  classifyClinicalRawRetirement,
  clinicalPageResourceDigests,
  readClinicalRawBatchSetSha256,
  recheckClinicalRawRetirementUnderLocks,
  retireClinicalRawBatches,
  type ClinicalRawRetirementClassification,
  type RetirableClinicalBatch,
} from "../src/clinical-duplicate-cleanup.ts";
import {
  checkRepeatedClinicalPage,
  importClinicalFhirSnapshot,
  type ClinicalFhirSnapshotAttachment,
  type ClinicalFhirSnapshotImportInput,
} from "../src/clinical-records.ts";
import { enqueueClinicalEnrichment } from "../src/clinical-enrichment.ts";

const tempRoots: string[] = [];

async function createVault(createdAt = "2020-01-01T00:00:00.000Z"): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "murph-clinical-cleanup-"));
  tempRoots.push(root);
  await initializeVault({ vaultRoot: root, timezone: "UTC", createdAt });
  return root;
}

afterEach(async () => {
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

interface BatchPageSpec {
  slice: ClinicalFhirRetrievalSlice;
  content: string;
  attachments?: Array<{ resourceId: string; mediaType: string; bytes: Buffer }>;
  rememberLocator?: boolean;
}

/**
 * One SMART run, one page per batch. `bound: false` models runs from before Dec 2,
 * whose receipts carry no raw binding.
 */
async function importRun(input: {
  vaultRoot: string;
  runId: string;
  generation: number;
  fetchedAt: string;
  pages: BatchPageSpec[];
  bound?: boolean;
}) {
  const scopes = ["patient/Observation.read", "patient/DocumentReference.read", "offline_access"];
  let previous: { manifestPath: string; sha256: string } | undefined;
  const results = [];
  for (const [index, page] of input.pages.entries()) {
    const documentAttachments: ClinicalDocumentAttachment[] = [];
    const attachments = new Map<string, ClinicalFhirSnapshotAttachment>();
    for (const attachment of page.attachments ?? []) {
      const digest = sha256(attachment.bytes);
      const relativePath = `attachments/${digest}.bin`;
      documentAttachments.push({
        parentPageSha256: sha256(page.content), resourceType: "DocumentReference", resourceId: attachment.resourceId,
        attachmentIndex: 0, status: "downloaded", relativePath, mediaType: attachment.mediaType,
        sha256: digest, byteLength: attachment.bytes.length,
      });
      attachments.set(relativePath, { relativePath, contentBase64: attachment.bytes.toString("base64") });
    }
    const snapshotInput: ClinicalFhirSnapshotImportInput = {
      vaultRoot: input.vaultRoot,
      connectionId: CONNECTION_1,
      retrievalJobId: `${input.runId}-batch-${index}`,
      retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
      ...(input.bound === false ? {} : { evidenceRepresentation: "original-json-v1" as const }),
      sourceSystem: "epic-fhir",
      fhirBaseUrlHash: BASE_URL_HASH_1,
      patientIdHash: PATIENT_HASH_1,
      fetchedAt: input.fetchedAt,
      generation: input.generation,
      requestedScopes: scopes,
      grantedScopes: scopes,
      retrievalSlices: [page.slice],
      completedRetrievalSlices: [],
      batch: { runId: input.runId, index, ...(previous ? { previous } : {}) },
      pages: [{ queryScopeId: page.slice.queryScopeId, sliceId: page.slice.sliceId, resourceType: page.slice.resourceType, content: page.content }],
      ...(documentAttachments.length > 0 ? { documentAttachments, attachments: [...attachments.values()] } : {}),
      assertCurrent: async () => {},
    };
    const result = await importClinicalFhirSnapshot(snapshotInput, page.rememberLocator ? 0 : undefined);
    previous = { manifestPath: result.manifestPath, sha256: result.manifestSha256 };
    results.push(result);
  }
  return results;
}

const lab = labObservation();
const vital = vitalObservation();
const note = documentReference("doc-note-1", "text/html", { lastUpdated: "2026-06-01T10:00:00.000Z" });
const noteHtml = Buffer.from("<html><body><p>Synthetic visit note</p></body></html>");

function dailyPages(overrides: { labContent?: string; noteHtml?: Buffer } = {}): BatchPageSpec[] {
  return [
    { slice: OBS_SLICE_WHOLE, content: overrides.labContent ?? searchBundle([lab]) },
    { slice: VITALS_SLICE_WHOLE, content: searchBundle([vital]) },
    {
      slice: DOC_CLINICAL_NOTE_SLICE_WHOLE,
      content: searchBundle([note]),
      attachments: [{ resourceId: "doc-note-1", mediaType: "text/html", bytes: overrides.noteHtml ?? noteHtml }],
    },
  ];
}

/**
 * Gen 1 creates the records; gens 2 (before receipt binding) and 3 (bound) are
 * repeats; gen 7 is the latest retrieval and seeds the repeat locator.
 */
async function seedDailyRuns(vaultRoot: string, gen2Pages = dailyPages(), gen3Pages = dailyPages(), gen3Bound = true) {
  const gen1 = await importRun({ vaultRoot, runId: "run_gen_1", generation: 1, fetchedAt: "2026-11-20T01:00:00.000Z", pages: dailyPages(), bound: false });
  const gen2 = await importRun({ vaultRoot, runId: "run_gen_2", generation: 2, fetchedAt: "2026-11-21T01:00:00.000Z", pages: gen2Pages, bound: false });
  const gen3 = await importRun({ vaultRoot, runId: "run_gen_3", generation: 3, fetchedAt: "2026-12-03T01:00:00.000Z", pages: gen3Pages, bound: gen3Bound });
  const gen7 = await importRun({
    vaultRoot, runId: "run_gen_7", generation: 7, fetchedAt: "2026-12-07T01:00:00.000Z",
    pages: dailyPages().map((page) => ({ ...page, rememberLocator: true })),
  });
  return { gen1, gen2, gen3, gen7 };
}

function retirablePaths(classification: Pick<ClinicalRawRetirementClassification, "retirableBatches">): string[] {
  return classification.retirableBatches.flatMap((batch) => batch.files.map((file) => file.relativePath)).sort();
}

async function manifestFiles(manifestPath: string, vaultRoot: string): Promise<string[]> {
  const manifest = JSON.parse(await readFile(path.join(vaultRoot, manifestPath), "utf8"));
  const directory = path.posix.dirname(manifestPath);
  return [
    ...manifest.resourceFiles.map((file: { relativePath: string }) => `${directory}/${file.relativePath}`),
    ...(manifest.documentAttachments ?? []).map((file: { relativePath: string }) => `${directory}/${file.relativePath}`),
  ];
}

async function retireAll(vaultRoot: string, classification: ClinicalRawRetirementClassification) {
  const rechecked = await recheckClinicalRawRetirementUnderLocks({ vaultRoot, classification });
  for (const batches of chunkClinicalRawRetirement(rechecked)) {
    await retireClinicalRawBatches({ vaultRoot, batches, retiredAt: "2026-12-08T00:00:00.000Z" });
  }
  return rechecked;
}

async function copyVault(vaultRoot: string): Promise<string> {
  const copy = await mkdtemp(path.join(tmpdir(), "murph-clinical-control-"));
  tempRoots.push(copy);
  await cp(vaultRoot, copy, { recursive: true });
  return copy;
}

async function expectSameVaultReads(cleanedVault: string, controlVault: string) {
  const validation = await validateVault({ vaultRoot: cleanedVault });
  expect(validation.issues).toEqual([]);
  const entities = async (root: string) => (await listCanonicalEntities(root, { limit: 500 }))
    .filter((entity) => entity.family !== "audit")
    .sort((a, b) => a.entityId.localeCompare(b.entityId));
  expect(await entities(cleanedVault)).toEqual(await entities(controlVault));
  expect(await listMetricPoints(cleanedVault, { limit: 500 })).toEqual(await listMetricPoints(controlVault, { limit: 500 }));
  expect(await readClinicalPresentationAliases(cleanedVault)).toEqual(await readClinicalPresentationAliases(controlVault));
  const exportPack = async (root: string) => {
    const pack = buildExportPack(await readVaultTolerant(root), { packId: "parity", generatedAt: "2026-12-08T00:00:00.000Z" });
    return { health: pack.health, journalEntries: pack.journalEntries, entities: pack.entities.filter((entity) => entity.family !== "audit") };
  };
  expect(await exportPack(cleanedVault)).toEqual(await exportPack(controlVault));
}

/**
 * Appends a revision of the record whose evidence names `label`, moving every path it
 * names from one batch directory to another. It builds states the importer reaches
 * only through older histories.
 */
async function moveRecordSource(vaultRoot: string, label: string, from: string, to: string) {
  for (const relativePath of await listEventLedgerShardPaths(vaultRoot)) {
    const current = (await readEventLedgerShardRecords({ vaultRoot, relativePath }))
      .filter((record) => JSON.stringify(record.evidence ?? []).includes(`"${label}"`)).at(-1);
    if (!current) continue;
    const next = JSON.parse(JSON.stringify(current).replaceAll(from, to));
    const lifecycle = current.lifecycle as { revision?: number } | undefined;
    next.lifecycle = { ...lifecycle, revision: (lifecycle?.revision ?? 1) + 1 };
    await appendFile(path.join(vaultRoot, relativePath), `${JSON.stringify(next)}\n`);
    return;
  }
  throw new Error(`No record names ${label}.`);
}

async function exists(vaultRoot: string, relativePath: string): Promise<boolean> {
  return stat(path.join(vaultRoot, relativePath)).then(() => true, () => false);
}

describe("clinical raw retirement", () => {
  it("retires unnamed earlier copies a kept copy holds, and the vault validates and reads the same", async () => {
    const vaultRoot = await createVault();
    const { gen1, gen2, gen3, gen7 } = await seedDailyRuns(vaultRoot);
    const controlVault = await copyVault(vaultRoot);

    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const gen2Files = (await Promise.all(gen2.map((batch) => manifestFiles(batch.manifestPath, vaultRoot)))).flat();
    const gen3Attachment = (await manifestFiles(gen3[2]!.manifestPath, vaultRoot)).find((file) => file.includes("/attachments/"))!;
    const retirable = retirablePaths(classification);

    expect(classification.unreadablePins).toBe(false);
    expect(classification.targetBatchCount).toBe(gen1.length + gen2.length + gen3.length);
    // Gen 2 predates receipt binding, so all of it goes; gen 3's receipt names its pages, so only its attachment goes.
    expect(retirable).toEqual(expect.arrayContaining([...gen2Files, gen3Attachment]));
    expect(retirable.some((file) => file.includes("run_gen_7"))).toBe(false);
    expect(retirable.filter((file) => file.includes("run_gen_3"))).toEqual([gen3Attachment]);
    expect(classification.keptFileCounts.event_ref).toBeGreaterThanOrEqual(gen1.length);
    expect(classification.keptFileCounts.receipt_ref).toBe(gen3.length);
    expect(classification.retirableFileCount).toBe(retirable.length);

    await retireAll(vaultRoot, classification);
    for (const file of retirable) expect(await exists(vaultRoot, file), file).toBe(false);
    const record = JSON.parse(await readFile(path.join(vaultRoot, path.posix.dirname(gen2[0]!.manifestPath), "retired.json"), "utf8"));
    expect(record).toMatchObject({ schemaVersion: "murph.clinical-raw-retirement.v1", manifestSha256: gen2[0]!.manifestSha256 });
    await expectSameVaultReads(vaultRoot, controlVault);

    // A second pass finds nothing more; retired batches stay targets for what they still hold.
    const again = await classifyClinicalRawRetirement({ vaultRoot });
    expect(again.retirableFileCount).toBe(0);
    expect(again.targetBatchCount).toBe(classification.targetBatchCount);
    expect(again.keptFileCounts.unreadable).toBeUndefined();

    // The repeat locator still reads the kept gen 7 baseline.
    const repeated = await checkRepeatedClinicalPage({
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
    }, 0);
    expect(repeated?.counts.rawFileCount).toBe(0);
    expect(gen7).toHaveLength(3);
  });

  it("keeps each connection's latest retrieval whole, and retires an earlier one once a later sync holds it", async () => {
    const vaultRoot = await createVault();
    await importRun({ vaultRoot, runId: "run_gen_1", generation: 1, fetchedAt: "2026-12-07T01:00:00.000Z", pages: dailyPages(), bound: false });
    const gen2 = await importRun({ vaultRoot, runId: "run_gen_2", generation: 2, fetchedAt: "2026-12-08T01:00:00.000Z", pages: dailyPages(), bound: false });
    // Nothing names the latest copy, and it stays whole.
    const first = await classifyClinicalRawRetirement({ vaultRoot });
    expect(retirablePaths(first).some((file) => file.includes("run_gen_2"))).toBe(false);
    expect(first.batchSetSha256).toBe(await readClinicalRawBatchSetSha256(vaultRoot));

    // A later sync stores its own copy, so the one before it can go.
    await importRun({ vaultRoot, runId: "run_gen_3", generation: 3, fetchedAt: "2026-12-09T01:00:00.000Z", pages: dailyPages(), bound: false });
    const controlVault = await copyVault(vaultRoot);
    const second = await classifyClinicalRawRetirement({ vaultRoot });
    expect(second.batchSetSha256).not.toBe(first.batchSetSha256);
    const gen2Files = (await Promise.all(gen2.map((batch) => manifestFiles(batch.manifestPath, vaultRoot)))).flat();
    expect(retirablePaths(second)).toEqual(expect.arrayContaining(gen2Files));
    expect(retirablePaths(second).some((file) => file.includes("run_gen_3"))).toBe(false);
    await retireAll(vaultRoot, second);
    // Retiring files leaves the batch set as it was, and the vault reads the same.
    expect(await readClinicalRawBatchSetSha256(vaultRoot)).toBe(second.batchSetSha256);
    await expectSameVaultReads(vaultRoot, controlVault);
  });

  it("retires a copy only an earlier revision or a withdrawn fact names, and keeps one a current or deleted source record names", async () => {
    const vaultRoot = await createVault();
    const { gen2, gen3, gen7 } = await seedDailyRuns(vaultRoot);
    const noteCopy = async (batch: { manifestPath: string }) => (await manifestFiles(batch.manifestPath, vaultRoot)).find((file) => file.includes("/attachments/"))!;
    const [labPage] = await manifestFiles(gen2[0]!.manifestPath, vaultRoot);
    const [vitalsPage] = await manifestFiles(gen2[1]!.manifestPath, vaultRoot);
    const externalRef = (resourceId: string, facet?: string) => ({ system: "synthetic-ehr", resourceType: "document-reference", resourceId, ...(facet ? { facet } : {}) });
    const fact = (rawRefs: string[], options: { id?: string; externalRef?: ReturnType<typeof externalRef> } = {}) => upsertEvent({ vaultRoot, payload: {
      ...(options.id ? { id: options.id } : {}), ...(options.externalRef ? { externalRef: options.externalRef } : {}),
      kind: "note", occurredAt: "2026-12-08T09:00:00.000Z", title: "Synthetic fact", note: "Read from a note.", rawRefs,
    } });
    // A fact withdrawn and made again from a later copy, the way a superseded document's facts are.
    const remade = await fact([await noteCopy(gen2[2]!)]);
    await fact([await noteCopy(gen7[2]!)], { id: remade.eventId });
    const withdrawn = await fact([await noteCopy(gen3[2]!)], { externalRef: externalRef("doc-note-1", "fact-1") });
    await deleteEvent({ vaultRoot, eventId: withdrawn.eventId });
    // A deleted source record: the import's keep proof and parser holds still read its page.
    const source = await fact([vitalsPage!], { externalRef: externalRef("synthetic-source") });
    await deleteEvent({ vaultRoot, eventId: source.eventId });
    await fact([labPage!]);
    const controlVault = await copyVault(vaultRoot);

    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const retirable = retirablePaths(classification);
    expect(retirable).toEqual(expect.arrayContaining([await noteCopy(gen2[2]!), await noteCopy(gen3[2]!)]));
    expect(retirable).not.toContain(labPage);
    expect(retirable).not.toContain(vitalsPage);
    await retireAll(vaultRoot, classification);
    // The earlier revisions still name the retired copies, which their records list.
    await expectSameVaultReads(vaultRoot, controlVault);
  });

  it("retires more from a batch an earlier pass retired from, replacing its record with one listing both", async () => {
    const vaultRoot = await createVault();
    const { gen2 } = await seedDailyRuns(vaultRoot);
    const controlVault = await copyVault(vaultRoot);
    // The note's batch: its page and its attachment are both copies.
    const batchDirectory = path.posix.dirname(gen2[2]!.manifestPath);
    const recordPath = `${batchDirectory}/retired.json`;

    // An earlier pass, under narrower rules, retired only the batch's pages.
    const full = await classifyClinicalRawRetirement({ vaultRoot });
    const pagesOnly = full.retirableBatches.map((batch) => ({ ...batch, files: batch.files.filter((file) => !file.relativePath.includes("/attachments/")) }))
      .filter((batch) => batch.files.length > 0);
    const attachments = retirablePaths(full).filter((file) => file.startsWith(`${batchDirectory}/attachments/`));
    expect(attachments.length).toBeGreaterThan(0);
    await retireClinicalRawBatches({ vaultRoot, batches: pagesOnly, retiredAt: "2026-12-07T00:00:00.000Z" });
    const first = JSON.parse(await readFile(path.join(vaultRoot, recordPath), "utf8"));
    expect(first.files.some((file: string) => file.startsWith("attachments/"))).toBe(false);

    // The next pass retires the rest from the same batch, guarded by the record it read.
    const next = await classifyClinicalRawRetirement({ vaultRoot });
    expect(retirablePaths(next)).toEqual(expect.arrayContaining(attachments));
    expect(retirablePaths(next).filter((file) => !file.includes("/attachments/"))).toEqual([]);
    expect(next.keptFileCounts.unreadable).toBeUndefined();
    const batch = next.retirableBatches.find((candidate) => candidate.directory === batchDirectory)!;
    expect(batch.retirement).toMatchObject({ sha256: sha256(await readFile(path.join(vaultRoot, recordPath))), files: first.files });
    await retireAll(vaultRoot, next);
    const replaced = JSON.parse(await readFile(path.join(vaultRoot, recordPath), "utf8"));
    expect(replaced).toMatchObject({ schemaVersion: "murph.clinical-raw-retirement.v1", manifestSha256: gen2[2]!.manifestSha256, retiredAt: "2026-12-08T00:00:00.000Z" });
    expect(replaced.files).toEqual([...first.files, ...attachments.map((file) => file.slice(batchDirectory.length + 1))].sort());
    for (const file of attachments) expect(await exists(vaultRoot, file), file).toBe(false);
    await expectSameVaultReads(vaultRoot, controlVault);
    expect((await classifyClinicalRawRetirement({ vaultRoot })).retirableFileCount).toBe(0);
  });

  it("commits nothing when a batch's retirement record changed after classification, and never retargets a record it cannot read", async () => {
    const vaultRoot = await createVault();
    const { gen2 } = await seedDailyRuns(vaultRoot);
    const batchDirectory = path.posix.dirname(gen2[2]!.manifestPath);
    const recordPath = path.join(vaultRoot, batchDirectory, "retired.json");
    const full = await classifyClinicalRawRetirement({ vaultRoot });
    const ofBatch = full.retirableBatches.find((batch) => batch.directory === batchDirectory)!;
    const [page, ...rest] = ofBatch.files;
    await retireClinicalRawBatches({ vaultRoot, batches: [{ ...ofBatch, files: [page!] }], retiredAt: "2026-12-07T00:00:00.000Z" });

    // Classified before the batch had a record: the commit is refused and nothing is deleted.
    await expect(retireClinicalRawBatches({ vaultRoot, batches: [{ ...ofBatch, files: rest }], retiredAt: "2026-12-08T00:00:00.000Z" }))
      .rejects.toThrow("Clinical raw batch changed before retirement commit.");
    for (const file of rest) expect(await exists(vaultRoot, file.relativePath), file.relativePath).toBe(true);

    // Classified before another writer touched the record: the commit is refused and nothing is deleted.
    const next = await classifyClinicalRawRetirement({ vaultRoot });
    const original = await readFile(recordPath);
    await writeFile(recordPath, original.toString("utf8").replace("2026-12-07T00:00:00.000Z", "2026-12-07T00:00:01.000Z"));
    await expect(retireAll(vaultRoot, next)).rejects.toThrow("Clinical raw batch changed before retirement commit.");
    for (const file of rest) expect(await exists(vaultRoot, file.relativePath), file.relativePath).toBe(true);

    // A record bound to another manifest leaves its batch a holder only.
    await writeFile(recordPath, original.toString("utf8").replace(gen2[2]!.manifestSha256, "0".repeat(64)));
    const unreadable = await classifyClinicalRawRetirement({ vaultRoot });
    expect(unreadable.retirableBatches.some((batch) => batch.directory === batchDirectory)).toBe(false);
    expect(unreadable.targetBatchCount).toBe(full.targetBatchCount - 1);
  });

  it("retires an earlier rendered copy that a kept copy of the same document says the same as, including the live record's copy with its digest in retired.json", async () => {
    // A synthetic summary: its generator stamps each copy with its own id and time.
    const ccda = (stamp: string, rate: string) => Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>`
      + `<ClinicalDocument xmlns="urn:hl7-org:v3"><id root="2.16.840.1.113883.3.${stamp}"/><effectiveTime value="${stamp}"/>`
      + `<component><structuredBody><component><section><text>Heart rate ${rate} bpm.</text></section></component></structuredBody></component></ClinicalDocument>`);
    // A synthetic note as Epic renders it, naming its citation anchor afresh on each download.
    const note = (stamp: string) => Buffer.from(`<html><body><p>Heart rate 70 bpm.</p>`
      + `<span id="epiccitedata${stamp.slice(0, 8)}-0000-4000-8000-${stamp.slice(8).padStart(12, "0")}">Plan</span></body></html>`);
    const pages = (stamp: string, changedRate: string, noteStamp = stamp, extra: Array<{ resourceId: string; bytes: Buffer }> = []): BatchPageSpec[] => [{
      slice: DOC_SUMMARY_SLICE_WHOLE,
      content: searchBundle(["doc-sum-1", "doc-sum-2", "doc-sum-5", ...extra.map((document) => document.resourceId)]
        .map((id) => documentReference(id, "application/xml"))),
      attachments: [
        { resourceId: "doc-sum-1", mediaType: "application/xml", bytes: ccda(stamp, "70") },
        { resourceId: "doc-sum-2", mediaType: "application/xml", bytes: ccda(stamp, changedRate) },
        { resourceId: "doc-sum-5", mediaType: "application/xml", bytes: ccda(stamp, "68") },
        ...extra.map((document) => ({ ...document, mediaType: "application/xml" })),
      ],
    }, {
      slice: DOC_CLINICAL_NOTE_SLICE_WHOLE,
      content: searchBundle([documentReference("doc-note-1", "text/html")]),
      attachments: [{ resourceId: "doc-note-1", mediaType: "text/html", bytes: note(noteStamp) }],
    }];
    const vaultRoot = await createVault();
    const gen1 = await importRun({ vaultRoot, runId: "run_gen_1", generation: 1, fetchedAt: "2026-12-07T01:00:00.000Z", pages: pages("20261207010000", "71"), bound: false });
    const gen2 = await importRun({
      vaultRoot, runId: "run_gen_2", generation: 2, fetchedAt: "2026-12-08T01:00:00.000Z", bound: false,
      // Another document shares the fifth summary's file.
      pages: pages("20261208010000", "71", "20261207010000", [{ resourceId: "doc-sum-4", bytes: ccda("20261208010000", "68") }]),
    });
    // A new document says what the second summary said before, but it is another document.
    await importRun({
      vaultRoot, runId: "run_gen_3", generation: 3, fetchedAt: "2026-12-09T01:00:00.000Z", bound: false,
      pages: pages("20261209010000", "72", "20261209010000", [{ resourceId: "doc-sum-3", bytes: ccda("20261209010000", "71") }]),
    });
    const copyPath = (run: typeof gen2, batch: number, bytes: Buffer) => `${path.posix.dirname(run[batch]!.manifestPath)}/attachments/${sha256(bytes)}.bin`;
    const gen2Path = (batch: number, stamp: string, rate: string) => copyPath(gen2, batch, ccda(stamp, rate));
    const controlVault = await copyVault(vaultRoot);

    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const retirable = retirablePaths(classification);
    // The latest copy of the first summary says the same, under new stamps: both older copies go,
    // and the live record's first copy saves its content digest in retired.json.
    expect(retirable).toContain(gen2Path(0, "20261208010000", "70"));
    expect(retirable).toContain(copyPath(gen1, 0, ccda("20261207010000", "70")));
    // The second summary changed. Its newest version stays and holds the earlier one,
    // though only another document says what that one said.
    expect(retirable).toContain(gen2Path(0, "20261208010000", "71"));
    // A file two documents share is compared by its bytes.
    expect(retirable).not.toContain(gen2Path(0, "20261208010000", "68"));
    // A note is rendered again too: both earlier copies retire once a newer copy holds the same content.
    expect(retirable).toContain(copyPath(gen2, 1, note("20261207010000")));
    expect(retirable).toContain(copyPath(gen1, 1, note("20261207010000")));
    await retireAll(vaultRoot, classification);
    await expectSameVaultReads(vaultRoot, controlVault);
    const gen1SummaryRetired = JSON.parse(await readFile(path.join(vaultRoot, path.posix.dirname(gen1[0]!.manifestPath), "retired.json"), "utf8"));
    expect(Object.keys(gen1SummaryRetired.contentDigests ?? {})).toContain(`attachments/${sha256(ccda("20261207010000", "70"))}.bin`);

    // The next sync still proves both documents unchanged from their retired.json digests.
    const gen4 = await importRun({
      vaultRoot, runId: "run_gen_4", generation: 4, fetchedAt: "2026-12-10T01:00:00.000Z", bound: false,
      pages: pages("20261210010000", "72", "20261210010000", [{ resourceId: "doc-sum-3", bytes: ccda("20261210010000", "71") }]),
    });
    expect(gen4.map((result) => result.canonical.supersededCount)).toEqual([0, 0]);
  });

  it("keeps only the newest readable version of each Epic summary, while retiring a live-cited copy only when a kept copy says the same", async () => {
    const ccda = (stamp: string, text: string) => Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>`
      + `<ClinicalDocument xmlns="urn:hl7-org:v3"><id root="2.16.840.1.113883.3.${stamp}"/><effectiveTime value="${stamp}"/>`
      + `<component><structuredBody><component><section><text>${text}</text></section></component></structuredBody></component></ClinicalDocument>`);
    const html = (text: string) => Buffer.from(`<html><body><p>${text}</p></body></html>`);
    const vaultRoot = await createVault();
    const run = (generation: number, summaries: Array<[string, Buffer]>, note: Buffer) => importRun({
      vaultRoot, runId: `run_gen_${generation}`, generation, fetchedAt: `2026-12-0${generation}T01:00:00.000Z`, bound: false,
      pages: [{
        slice: DOC_SUMMARY_SLICE_WHOLE,
        content: searchBundle(summaries.map(([id]) => documentReference(id, "application/xml"))),
        attachments: summaries.map(([resourceId, bytes]) => ({ resourceId, mediaType: "application/xml", bytes })),
      }, {
        slice: DOC_CLINICAL_NOTE_SLICE_WHOLE,
        content: searchBundle([documentReference("doc-note-1", "text/html")]),
        attachments: [{ resourceId: "doc-note-1", mediaType: "text/html", bytes: note }],
      }],
    });
    // Epic renders each summary again with the chart as it is now; a note changes only when amended.
    const gen1 = await run(1, [["doc-sum-1", ccda("20261201", "Weight 70 kg")], ["doc-sum-2", ccda("20261201", "Pulse 60")],
      ["doc-sum-3", ccda("20261201", "Pulse 50")]], html("Plan A"));
    const gen2 = await run(2, [["doc-sum-1", ccda("20261202", "Weight 71 kg")], ["doc-sum-2", ccda("20261202", "Pulse 61")],
      ["doc-sum-3", ccda("20261202", "Pulse 51")]], html("Plan B"));
    // The latest sync: the first summary changed again, the second says what it said under new stamps,
    // and the third's newest version cannot be read.
    const gen3 = await run(3, [["doc-sum-1", ccda("20261203", "Weight 72 kg")], ["doc-sum-2", ccda("20261203", "Pulse 61")],
      ["doc-sum-3", Buffer.from([0x3c, 0xff, 0xfe, 0x3e])]], html("Plan B"));
    const copy = (batch: { manifestPath: string }, bytes: Buffer) => `${path.posix.dirname(batch.manifestPath)}/attachments/${sha256(bytes)}.bin`;
    const controlVault = await copyVault(vaultRoot);

    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const retirable = retirablePaths(classification);
    // Earlier versions go once a newer one is kept.
    expect(retirable).toContain(copy(gen1[0]!, ccda("20261201", "Weight 70 kg")));
    expect(retirable).toContain(copy(gen2[0]!, ccda("20261202", "Weight 71 kg")));
    expect(retirable).toContain(copy(gen1[0]!, ccda("20261201", "Pulse 60")));
    // The second summary's gen2 copy says the same as gen3, so it retires with its digest saved.
    expect(retirable).toContain(copy(gen2[0]!, ccda("20261202", "Pulse 61")));
    // A version whose content cannot be read holds nothing.
    expect(retirable).not.toContain(copy(gen2[0]!, ccda("20261202", "Pulse 51")));
    // A note's earlier version is not a summary: it stays.
    expect(retirable).not.toContain(copy(gen1[1]!, html("Plan A")));
    expect(await exists(vaultRoot, copy(gen3[0]!, ccda("20261203", "Weight 72 kg")))).toBe(true);
    await retireAll(vaultRoot, classification);
    await expectSameVaultReads(vaultRoot, controlVault);
    // The next sync still proves the unchanged summary and note unchanged.
    const gen4 = await run(4, [["doc-sum-1", ccda("20261204", "Weight 72 kg")], ["doc-sum-2", ccda("20261204", "Pulse 61")],
      ["doc-sum-3", Buffer.from([0x3c, 0xff, 0xfe, 0x3e])]], html("Plan B"));
    expect(gen4.map((result) => result.canonical.supersededCount)).toEqual([0, 0]);
  });

  it("never retires a summary's newest version: not for an older kept version, nor for another document sharing its file", async () => {
    const ccda = (stamp: string, text: string) => Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>`
      + `<ClinicalDocument xmlns="urn:hl7-org:v3"><id root="2.16.840.1.113883.3.${stamp}"/><effectiveTime value="${stamp}"/>`
      + `<component><structuredBody><component><section><text>${text}</text></section></component></structuredBody></component></ClinicalDocument>`);
    const vaultRoot = await createVault();
    const run = (generation: number, summaries: Array<[string, Buffer]>) => importRun({
      vaultRoot, runId: `run_gen_${generation}`, generation, fetchedAt: `2026-12-0${generation}T01:00:00.000Z`, bound: false,
      pages: [{
        slice: DOC_SUMMARY_SLICE_WHOLE,
        content: searchBundle(summaries.map(([id]) => documentReference(id, "application/xml"))),
        attachments: summaries.map(([resourceId, bytes]) => ({ resourceId, mediaType: "application/xml", bytes })),
      }],
    });
    const shared = ccda("20261201", "Shared text");
    const [gen1] = await run(1, [["doc-sum-6", shared], ["doc-sum-7", shared], ["doc-sum-4", ccda("20261201", "Temp 36")]]);
    const [gen2] = await run(2, [["doc-sum-4", ccda("20261202", "Temp 37")]]);
    await run(3, [["doc-sum-6", ccda("20261203", "Changed text")]]);
    const [dir1, dir2] = [gen1!, gen2!].map((batch) => path.posix.dirname(batch.manifestPath));
    // The fourth summary's record compares with its older version; the seventh's names no copy of it.
    await moveRecordSource(vaultRoot, "DocumentReference/doc-sum-4", dir2!, dir1!);
    await moveRecordSource(vaultRoot, "DocumentReference/doc-sum-7", dir1!, dir2!);

    const retirable = retirablePaths(await classifyClinicalRawRetirement({ vaultRoot }));
    // The fourth summary's newest version is not held by its older, kept one, and the live-cited
    // older version stays because no kept copy holds its content (only a different newer version exists).
    expect(retirable).not.toContain(`${dir2}/attachments/${sha256(ccda("20261202", "Temp 37"))}.bin`);
    expect(retirable).not.toContain(`${dir1}/attachments/${sha256(ccda("20261201", "Temp 36"))}.bin`);
    // A newer sixth summary does not hold the file the seventh shares with it.
    expect(retirable).not.toContain(`${dir1}/attachments/${sha256(shared)}.bin`);
  });

  it("retires dead bounded-window repeat-evidence batches, preserves contentDigests across re-retirement, and handles Epic RTF version headers", async () => {
    const rtf = (ver: string, text: string) => Buffer.from(`{\\rtf1\\epicV${ver}\\ansi ${text}\\par}`);
    const boundedSlice: ClinicalFhirRetrievalSlice = {
      queryScopeId: "document-references-notes",
      sliceId: "daily-2026-12-07",
      resourceType: "DocumentReference",
      coverage: "bounded-window",
      from: "2026-11-30T01:00:00.000Z",
      to: "2026-12-08T01:00:00.000Z",
      queryFingerprint: sha256("epic-fhir-r4:DocumentReference:search:patient:category=clinical-note:_count=100:v1"),
    };
    const vaultRoot = await createVault();
    const [gen1] = await importRun({
      vaultRoot, runId: "run_gen_1", generation: 1, fetchedAt: "2026-12-07T01:00:00.000Z", bound: false,
      pages: [{
        slice: boundedSlice,
        content: searchBundle([documentReference("doc-rtf-1", "text/rtf"), documentReference("doc-rtf-2", "text/rtf")]),
        attachments: [
          { resourceId: "doc-rtf-1", mediaType: "text/rtf", bytes: rtf("11802", "Note one") },
          { resourceId: "doc-rtf-2", mediaType: "text/rtf", bytes: rtf("11802", "Note two") },
        ],
      }],
    });
    // Simulate a legacy bounded-window repeat-evidence locator pointing at gen1.
    const repeatDir = path.join(vaultRoot, ".runtime/operations/clinical-records/repeat-evidence");
    await mkdir(repeatDir, { recursive: true });
    await writeFile(path.join(repeatDir, `${sha256("legacy-daily-locator")}.json`), JSON.stringify({
      schema: "murph.clinical-repeat-evidence.v1",
      pages: [{ manifestPath: gen1!.manifestPath, sha256: gen1!.manifestSha256, generation: 1 }],
    }));
    // Gen 2 brings a whole-family copy of doc-rtf-1 under a bumped Epic RTF version; doc-rtf-2 is not yet repeated.
    await importRun({
      vaultRoot, runId: "run_gen_2", generation: 2, fetchedAt: "2026-12-08T01:00:00.000Z", bound: false,
      pages: [{
        slice: DOC_CLINICAL_NOTE_SLICE_WHOLE,
        content: searchBundle([documentReference("doc-rtf-1", "text/rtf")]),
        attachments: [{ resourceId: "doc-rtf-1", mediaType: "text/rtf", bytes: rtf("11803", "Note one") }],
        rememberLocator: true,
      }],
    });
    const dir1 = path.posix.dirname(gen1!.manifestPath);
    const att1 = `${dir1}/attachments/${sha256(rtf("11802", "Note one"))}.bin`;
    const att2 = `${dir1}/attachments/${sha256(rtf("11802", "Note two"))}.bin`;

    // Pass 1: legacy bounded-window locator does NOT pin gen1; doc-rtf-1 retires with its contentDigest, doc-rtf-2 stays.
    const pass1 = await classifyClinicalRawRetirement({ vaultRoot });
    expect(retirablePaths(pass1)).toContain(att1);
    expect(retirablePaths(pass1)).not.toContain(att2);
    await retireAll(vaultRoot, pass1);
    const retired1 = JSON.parse(await readFile(path.join(vaultRoot, dir1, "retired.json"), "utf8"));
    const rel1 = att1.slice(dir1.length + 1);
    const rel2 = att2.slice(dir1.length + 1);
    expect(retired1.contentDigests?.[rel1]).toMatch(/^[a-f0-9]{64}$/u);

    // Gen 3 repeats both notes under \epicV11804; pass 2 re-retires gen1 and MUST preserve rel1's contentDigest.
    const [gen3] = await importRun({
      vaultRoot, runId: "run_gen_3", generation: 3, fetchedAt: "2026-12-09T01:00:00.000Z", bound: false,
      pages: [{
        slice: DOC_CLINICAL_NOTE_SLICE_WHOLE,
        content: searchBundle([documentReference("doc-rtf-1", "text/rtf"), documentReference("doc-rtf-2", "text/rtf")]),
        attachments: [
          { resourceId: "doc-rtf-1", mediaType: "text/rtf", bytes: rtf("11804", "Note one") },
          { resourceId: "doc-rtf-2", mediaType: "text/rtf", bytes: rtf("11804", "Note two") },
        ],
      }],
    });
    expect(gen3!.canonical.supersededCount).toBe(0);
    const pass2 = await classifyClinicalRawRetirement({ vaultRoot });
    expect(retirablePaths(pass2)).toContain(att2);
    await retireAll(vaultRoot, pass2);
    const retired2 = JSON.parse(await readFile(path.join(vaultRoot, dir1, "retired.json"), "utf8"));
    expect(retired2.contentDigests?.[rel1]).toBe(retired1.contentDigests[rel1]);
    expect(retired2.contentDigests?.[rel2]).toMatch(/^[a-f0-9]{64}$/u);
    expect((await validateVault({ vaultRoot })).valid).toBe(true);
  });

  it("drops a different-content summary candidate during locked recheck if a live record starts citing it", async () => {
    const ccda = (stamp: string, text: string) => Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>`
      + `<ClinicalDocument xmlns="urn:hl7-org:v3"><id root="2.16.840.1.113883.3.${stamp}"/><effectiveTime value="${stamp}"/>`
      + `<component><structuredBody><component><section><text>${text}</text></section></component></structuredBody></component></ClinicalDocument>`);
    const vaultRoot = await createVault();
    const run = (generation: number, text: string) => importRun({
      vaultRoot, runId: `run_gen_${generation}`, generation, fetchedAt: `2026-12-0${generation}T01:00:00.000Z`, bound: false,
      pages: [{
        slice: DOC_SUMMARY_SLICE_WHOLE,
        content: searchBundle([documentReference("doc-race", "application/xml")]),
        attachments: [{ resourceId: "doc-race", mediaType: "application/xml", bytes: ccda(`2026120${generation}`, text) }],
      }],
    });
    const [gen1] = await run(1, "Version A");
    const [gen2] = await run(2, "Version B");
    const [dir1, dir2] = [gen1!, gen2!].map((b) => path.posix.dirname(b.manifestPath));
    const v1Path = `${dir1}/attachments/${sha256(ccda("20261201", "Version A"))}.bin`;
    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    expect(retirablePaths(classification)).toContain(v1Path);
    // Before recheck under locks, the live record now points back to gen1 (different content from gen2).
    await moveRecordSource(vaultRoot, "DocumentReference/doc-race", dir2!, dir1!);
    const rechecked = await recheckClinicalRawRetirementUnderLocks({ vaultRoot, classification });
    expect(rechecked.flatMap((b) => b.files.map((f) => f.relativePath))).not.toContain(v1Path);
  });

  it("preserves a surviving copy of a live-cited retired summary across later passes when a stale newer fetch differs, then releases it once a newer revision is accepted", async () => {
    const { readNextClinicalEnrichment } = await import("../src/clinical-enrichment.ts");
    const ccda = (stamp: string, text: string) => Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>`
      + `<ClinicalDocument xmlns="urn:hl7-org:v3"><id root="2.16.840.1.113883.3.${stamp}"/><effectiveTime value="${stamp}"/>`
      + `<component><structuredBody><component><section><text>${text}</text></section></component></structuredBody></component></ClinicalDocument>`);
    const vaultRoot = await createVault();
    const doc = (lastUpdated: string) => documentReference("doc-stale-rev", "application/xml", { lastUpdated });
    const importSummary = (runId: string, generation: number, fetchedAt: string, lastUpdated: string, bytes: Buffer, rememberLocator = false) =>
      importRun({
        vaultRoot, runId, generation, fetchedAt, bound: false,
        pages: [{
          slice: DOC_SUMMARY_SLICE_WHOLE,
          content: searchBundle([doc(lastUpdated)]),
          attachments: [{ resourceId: "doc-stale-rev", mediaType: "application/xml", bytes }],
          rememberLocator,
        }],
      });

    // Pass 1: publish A (live record cites A) and same-content B at the same revision; retire A, keeping B.
    const bytesA = ccda("20261201010000", "Live summary body");
    const bytesB = ccda("20261202010000", "Live summary body");
    const [gen1] = await importSummary("run_gen_1", 1, "2026-12-01T01:00:00.000Z", "2026-11-20T10:00:00.000Z", bytesA);
    const [gen2] = await importSummary("run_gen_2", 2, "2026-12-02T01:00:00.000Z", "2026-11-20T10:00:00.000Z", bytesB, true);
    const pathA = `${path.posix.dirname(gen1!.manifestPath)}/attachments/${sha256(bytesA)}.bin`;
    const pathB = `${path.posix.dirname(gen2!.manifestPath)}/attachments/${sha256(bytesB)}.bin`;

    const pass1 = await classifyClinicalRawRetirement({ vaultRoot });
    expect(retirablePaths(pass1)).toContain(pathA);
    await retireAll(vaultRoot, pass1);
    expect(await exists(vaultRoot, pathA)).toBe(false);
    expect(await exists(vaultRoot, pathB)).toBe(true);

    // Publish different-content C with an OLDER meta.lastUpdated so Core skips it and the canonical record still cites A.
    // Advance repeat-evidence to C and finish/compact its enrichment job so B is no longer repeat- or enrichment-pinned.
    const bytesC = ccda("20261203010000", "Stale older summary body");
    const [gen3] = await importSummary("run_gen_3", 3, "2026-12-03T01:00:00.000Z", "2026-11-10T10:00:00.000Z", bytesC, true);
    expect(gen3!.canonical.supersededCount).toBe(0);
    const { jobId } = await enqueueClinicalEnrichment({
      vaultRoot, manifestPath: gen3!.manifestPath, manifestSha256: gen3!.manifestSha256, keptAttachments: gen3!.keptDocumentAttachments,
    });
    // Mark C's enrichment terminal (stale-parent hold) and compact it out of pending.json.
    const jobFile = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment", `${jobId}.json`);
    const job = JSON.parse(await readFile(jobFile, "utf8"));
    job.status = "blocked";
    job.counts.held = 1;
    job.reason = "Some clinical document records require review.";
    await writeFile(jobFile, JSON.stringify(job, null, 2));
    expect(await readNextClinicalEnrichment({ vaultRoot })).toBeNull();

    // Pass 2: B is the sole surviving copy of A's still-live content, so different-content C must NOT retire B.
    const pass2 = await classifyClinicalRawRetirement({ vaultRoot });
    expect(retirablePaths(pass2)).not.toContain(pathB);
    const rechecked2 = await recheckClinicalRawRetirementUnderLocks({ vaultRoot, classification: pass2 });
    if (rechecked2.length > 0) await retireAll(vaultRoot, pass2);
    expect(await exists(vaultRoot, pathB)).toBe(true);
    expect(await readFile(path.join(vaultRoot, pathB))).toEqual(bytesB);

    // Pass 3: once an accepted NEWER revision D advances the canonical record off A, obsolete B retires normally.
    const bytesD = ccda("20261204010000", "Accepted newer summary body");
    const [gen4] = await importSummary("run_gen_4", 4, "2026-12-04T01:00:00.000Z", "2026-12-04T00:00:00.000Z", bytesD, true);
    expect(gen4!.canonical.supersededCount).toBe(1);
    const pass3 = await classifyClinicalRawRetirement({ vaultRoot });
    expect(retirablePaths(pass3)).toContain(pathB);
    await retireAll(vaultRoot, pass3);
    expect(await exists(vaultRoot, pathB)).toBe(false);
    expect((await validateVault({ vaultRoot })).valid).toBe(true);
  });

  it("keeps whole batches a repeat locator or an active enrichment job reads", async () => {
    const vaultRoot = await createVault();
    const { gen2 } = await seedDailyRuns(vaultRoot);
    const repeatDirectory = path.join(vaultRoot, ".runtime/operations/clinical-records/repeat-evidence");
    await mkdir(repeatDirectory, { recursive: true });
    await writeFile(path.join(repeatDirectory, `${sha256("synthetic-locator")}.json`), JSON.stringify({
      schema: "murph.clinical-repeat-evidence.v1",
      pages: [{ manifestPath: gen2[0]!.manifestPath, sha256: gen2[0]!.manifestSha256, generation: 2 }],
    }));
    await enqueueClinicalEnrichment({
      vaultRoot,
      manifestPath: gen2[2]!.manifestPath,
      manifestSha256: gen2[2]!.manifestSha256,
      keptAttachments: gen2[2]!.keptDocumentAttachments,
    });

    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const retirable = retirablePaths(classification);
    const pinnedDirectories = [gen2[0]!, gen2[2]!].map((batch) => `${path.posix.dirname(batch.manifestPath)}/`);
    expect(retirable.some((file) => pinnedDirectories.some((directory) => file.startsWith(directory)))).toBe(false);
    expect(retirable.some((file) => file.startsWith(`${path.posix.dirname(gen2[1]!.manifestPath)}/`))).toBe(true);
    expect(classification.keptFileCounts.pinned_dir).toBe(3);
  });

  it("keeps a page whose content no kept copy holds, and the newest copy of such an attachment", async () => {
    const vaultRoot = await createVault();
    // Same value, different number lexeme: no ledger change, but not the same original JSON.
    const relexed = searchBundle([lab]).replace('"value":101', '"value":101.0');
    const changedHtml = Buffer.from("<html><body><p>Synthetic visit note</p><!-- regenerated --></body></html>");
    const variant = dailyPages({ labContent: relexed, noteHtml: changedHtml });
    // Gen 3 unbound too, so its copy is a candidate rather than a kept holder.
    const { gen2, gen3 } = await seedDailyRuns(vaultRoot, variant, variant, false);

    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const retirable = retirablePaths(classification);
    const [labPage] = await manifestFiles(gen2[0]!.manifestPath, vaultRoot);
    const noteCopy = async (batch: { manifestPath: string }) => (await manifestFiles(batch.manifestPath, vaultRoot)).find((file) => file.includes("/attachments/"))!;
    // Two candidate pages never vouch for each other.
    expect(retirable).not.toContain(labPage);
    expect(classification.keptFileCounts.unproven_page).toBe(2);
    // Two candidate copies of one attachment: the newer stays and holds the older.
    expect(retirable).toContain(await noteCopy(gen2[2]!));
    expect(retirable).not.toContain(await noteCopy(gen3[2]!));
    expect(classification.keptFileCounts.unproven_attachment).toBe(1);
    const controlVault = await copyVault(vaultRoot);
    await retireAll(vaultRoot, classification);
    await expectSameVaultReads(vaultRoot, controlVault);
  });

  it("finds nothing retirable when pin state cannot be read", async () => {
    const vaultRoot = await createVault();
    await seedDailyRuns(vaultRoot);
    const shard = path.join(vaultRoot, "ledger/clinical-change-receipts", `${clinicalChangeRunRef("run_corrupt")}.jsonl`);
    await writeFile(shard, `${JSON.stringify({ schema: "murph.clinical-change-receipt.v99" })}\n`);
    const unreadable = await classifyClinicalRawRetirement({ vaultRoot });
    expect(unreadable.unreadablePins).toBe(true);
    expect(unreadable.retirableBatches).toEqual([]);
    await rm(shard);

    const enrichment = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment");
    await mkdir(enrichment, { recursive: true });
    await writeFile(path.join(enrichment, "pending.json"), JSON.stringify({ pending: [sha256("missing-job")] }));
    expect((await classifyClinicalRawRetirement({ vaultRoot })).unreadablePins).toBe(true);
  });

  it("refuses to go on when pin state turns unreadable before the locked recheck", async () => {
    const vaultRoot = await createVault();
    await seedDailyRuns(vaultRoot);
    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    expect(classification.retirableFileCount).toBeGreaterThan(0);
    const enrichment = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment");
    await mkdir(enrichment, { recursive: true });
    await writeFile(path.join(enrichment, "pending.json"), JSON.stringify({ pending: [sha256("missing-job")] }));
    await expect(recheckClinicalRawRetirementUnderLocks({ vaultRoot, classification }))
      .rejects.toThrow("pin state could not be read");
  });

  it("lists an attachment two documents share once, and retires it once", async () => {
    const vaultRoot = await createVault();
    const docA = documentReference("doc-shared-a", "text/html", { lastUpdated: "2026-06-01T10:00:00.000Z" });
    const docB = documentReference("doc-shared-b", "text/html", { lastUpdated: "2026-06-01T10:00:00.000Z" });
    const boilerplate = Buffer.from("<html><body><p>Synthetic shared summary</p></body></html>");
    const pages = (): BatchPageSpec[] => [{
      slice: DOC_CLINICAL_NOTE_SLICE_WHOLE,
      content: searchBundle([docA, docB]),
      attachments: [
        { resourceId: "doc-shared-a", mediaType: "text/html", bytes: boilerplate },
        { resourceId: "doc-shared-b", mediaType: "text/html", bytes: boilerplate },
      ],
    }];
    await importRun({ vaultRoot, runId: "run_gen_1", generation: 1, fetchedAt: "2026-11-20T01:00:00.000Z", pages: pages(), bound: false });
    const [gen2] = await importRun({ vaultRoot, runId: "run_gen_2", generation: 2, fetchedAt: "2026-11-21T01:00:00.000Z", pages: pages(), bound: false });
    await importRun({ vaultRoot, runId: "run_gen_7", generation: 7, fetchedAt: "2026-12-07T01:00:00.000Z", pages: pages() });
    const controlVault = await copyVault(vaultRoot);

    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const sharedPath = `${path.posix.dirname(gen2!.manifestPath)}/attachments/${sha256(boilerplate)}.bin`;
    expect(retirablePaths(classification).filter((file) => file === sharedPath)).toHaveLength(1);

    await retireAll(vaultRoot, classification);
    expect(await exists(vaultRoot, sharedPath)).toBe(false);
    await expectSameVaultReads(vaultRoot, controlVault);
  });

  it("keeps an attachment with a storage sidecar, and never counts one as a holder", async () => {
    const vaultRoot = await createVault();
    const { gen1, gen2, gen3, gen7 } = await seedDailyRuns(vaultRoot, dailyPages(), dailyPages(), false);
    const attachmentOf = async (batch: { manifestPath: string }) =>
      (await manifestFiles(batch.manifestPath, vaultRoot)).find((file) => file.includes("/attachments/"))!;
    const [gen1Attachment, gen2Attachment, gen3Attachment, gen7Attachment] = await Promise.all(
      [gen1[2]!, gen2[2]!, gen3[2]!, gen7[2]!].map(attachmentOf),
    );
    expect(retirablePaths(await classifyClinicalRawRetirement({ vaultRoot }))).toContain(gen3Attachment);
    // Sidecars on every other copy: gen 2 stays for its own sidecar, and gen 3 is left with no holder.
    for (const file of [gen1Attachment, gen2Attachment, gen7Attachment]) {
      await writeFile(path.join(vaultRoot, `${file}.storage.json`), "{}");
    }

    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const retirable = retirablePaths(classification);
    for (const file of [gen1Attachment, gen2Attachment, gen3Attachment]) expect(retirable).not.toContain(file);
    expect(classification.keptFileCounts.sidecar).toBeGreaterThanOrEqual(1);
    expect(classification.keptFileCounts.unproven_attachment).toBe(1);
  });

  it("drops files the locked recheck finds named, and refuses a batch whose manifest changed", async () => {
    const vaultRoot = await createVault();
    const { gen2 } = await seedDailyRuns(vaultRoot);
    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const gen2Directory = path.posix.dirname(gen2[1]!.manifestPath);
    expect(classification.retirableBatches.some((batch) => batch.directory === gen2Directory)).toBe(true);

    const repeatDirectory = path.join(vaultRoot, ".runtime/operations/clinical-records/repeat-evidence");
    await mkdir(repeatDirectory, { recursive: true });
    await writeFile(path.join(repeatDirectory, `${sha256("late-locator")}.json`), JSON.stringify({
      schema: "murph.clinical-repeat-evidence.v1",
      pages: [{ manifestPath: gen2[1]!.manifestPath, sha256: gen2[1]!.manifestSha256, generation: 2 }],
    }));
    const rechecked = await recheckClinicalRawRetirementUnderLocks({ vaultRoot, classification });
    expect(rechecked.some((batch) => batch.directory === gen2Directory)).toBe(false);
    expect(rechecked.length).toBe(classification.retirableBatches.length - 1);

    const [first] = rechecked;
    const stale = { ...first!, manifestSha256: sha256("another manifest") };
    await expect(retireClinicalRawBatches({ vaultRoot, batches: [stale], retiredAt: "2026-12-08T00:00:00.000Z" }))
      .rejects.toThrow("changed before retirement commit");
    for (const file of first!.files) expect(await exists(vaultRoot, file.relativePath)).toBe(true);
  });

  it("stops at once when asked to yield or abort", async () => {
    const vaultRoot = await createVault();
    await seedDailyRuns(vaultRoot);
    await expect(classifyClinicalRawRetirement({ vaultRoot, shouldYield: () => true }))
      .rejects.toBeInstanceOf(ClinicalDuplicateCleanupYieldedError);
    await expect(classifyClinicalRawRetirement({ vaultRoot, signal: AbortSignal.abort() })).rejects.toThrow();
  });

  it("fails closed on symlinked repeat-evidence or enrichment pin files before retiring raw copies", async () => {
    const vaultRoot = await createVault();
    await seedDailyRuns(vaultRoot);
    const outsideDir = await mkdtemp(path.join(tmpdir(), "murph-dup-symlink-out-"));
    tempRoots.push(outsideDir);
    const externalLocator = path.join(outsideDir, "locator.json");
    await writeFile(externalLocator, JSON.stringify({ schema: "murph.clinical-repeat-evidence.v1", pages: [] }));

    const repeatDir = path.join(vaultRoot, ".runtime/operations/clinical-records/repeat-evidence");
    await mkdir(repeatDir, { recursive: true });
    await symlink(externalLocator, path.join(repeatDir, `${sha256("symlinked-pin")}.json`));

    const cls = await classifyClinicalRawRetirement({ vaultRoot });
    expect(cls.unreadablePins).toBe(true);
    expect(cls.retirableBatches).toEqual([]);
  });
});

describe("chunkClinicalRawRetirement", () => {
  it("packs whole batches into commits of about 400 files", () => {
    const batch = (name: string, count: number): RetirableClinicalBatch => ({
      directory: `raw/clinical/fhir/conn/${name}`,
      manifestSha256: sha256(name),
      files: Array.from({ length: count }, (_, index) => ({ relativePath: `raw/clinical/fhir/conn/${name}/p-${index}.json`, sha256: sha256(`${name}${index}`), byteLength: 1 })),
    });
    const chunks = chunkClinicalRawRetirement([batch("a", 300), batch("b", 100), batch("c", 50), batch("d", 400)]);
    expect(chunks.map((chunk) => chunk.map((entry) => entry.directory.split("/").pop()))).toEqual([["a", "b"], ["c"], ["d"]]);
  });
  it("retires older Epic Smoking Status pages only on attested forward effectivePeriod.end progression, never on non-Epic or backward moves", async () => {
    const smoking = (end: string) => ({
      resourceType: "Observation",
      id: "obs-smoke-retire-1",
      status: "final",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "social-history" }] }],
      code: { coding: [{ system: "http://loinc.org", code: "72166-2" }] },
      subject: { reference: "Patient/synthetic-patient" },
      effectivePeriod: { start: "2024-10-25", end },
      valueCodeableConcept: { text: "Never" },
    });
    const writeSocialBatch = async (
      vaultRoot: string,
      input: { connectionId: string; runId: string; fetchedAt: string; sourceSystem: "epic-fhir" | "cerner-fhir"; end: string },
    ) => {
      const relPage = "observation-social-history/whole/Observation/page-0001.json";
      const content = searchBundle([smoking(input.end)]);
      const retrievalJobId = `${input.runId}-batch-0`;
      const batchDir = path.join(vaultRoot, "raw/clinical/fhir", input.connectionId, retrievalJobId);
      await mkdir(path.join(batchDir, path.posix.dirname(relPage)), { recursive: true });
      await writeFile(path.join(batchDir, relPage), content);
      await writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        schemaVersion: "murph.clinical-raw-manifest.v3",
        kind: "clinical_fhir_retrieval",
        connectionId: input.connectionId,
        retrievalJobId,
        retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
        batch: { runId: input.runId, index: 0 },
        sourceSystem: input.sourceSystem,
        fhirBaseUrlHash: BASE_URL_HASH_1,
        patientIdHash: PATIENT_HASH_1,
        fetchedAt: input.fetchedAt,
        requestedScopes: ["patient/Observation.read"],
        grantedScopes: ["patient/Observation.read"],
        retrievalSlices: [{
          queryScopeId: "observation-social-history",
          sliceId: "whole",
          resourceType: "Observation",
          coverage: "whole-family",
          queryFingerprint: sha256("social-history-whole"),
        }],
        completedRetrievalSlices: [],
        resourceFiles: [{
          queryScopeId: "observation-social-history",
          sliceId: "whole",
          resourceType: "Observation",
          relativePath: relPage,
          count: 1,
          sha256: sha256(content),
        }],
      }, null, 2));
    };

    // 1. Epic forward progression (Dec 7 at Dec 8 -> Dec 8 at Dec 9) retires the older copy cleanly.
    const epicVault = await createVault();
    await writeSocialBatch(epicVault, { connectionId: "conn-epic-smoke", runId: "run-1", fetchedAt: "2026-12-08T01:15:00.000Z", sourceSystem: "epic-fhir", end: "2026-12-07" });
    await writeSocialBatch(epicVault, { connectionId: "conn-epic-smoke", runId: "run-2", fetchedAt: "2026-12-09T01:15:00.000Z", sourceSystem: "epic-fhir", end: "2026-12-08" });
    const epicPlan = await classifyClinicalRawRetirement({ vaultRoot: epicVault });
    expect(epicPlan.retirableFileCount).toBe(1);

    // 2. Non-Epic provider (cerner-fhir) with identical moving ends must NOT retire.
    const cernerVault = await createVault();
    await writeSocialBatch(cernerVault, { connectionId: "conn-cerner-smoke", runId: "run-1", fetchedAt: "2026-12-08T01:15:00.000Z", sourceSystem: "cerner-fhir", end: "2026-12-07" });
    await writeSocialBatch(cernerVault, { connectionId: "conn-cerner-smoke", runId: "run-2", fetchedAt: "2026-12-09T01:15:00.000Z", sourceSystem: "cerner-fhir", end: "2026-12-08" });
    const cernerPlan = await classifyClinicalRawRetirement({ vaultRoot: cernerVault });
    expect(cernerPlan.retirableFileCount).toBe(0);
    expect(cernerPlan.keptFileCounts.unproven_page).toBe(1);

    // 3. Backward end move on Epic (Mar 15 -> Mar 14) must NOT retire the older copy.
    const backwardVault = await createVault();
    await writeSocialBatch(backwardVault, { connectionId: "conn-epic-back", runId: "run-1", fetchedAt: "2026-03-15T12:00:00.000Z", sourceSystem: "epic-fhir", end: "2026-03-15" });
    await writeSocialBatch(backwardVault, { connectionId: "conn-epic-back", runId: "run-2", fetchedAt: "2026-03-15T18:00:00.000Z", sourceSystem: "epic-fhir", end: "2026-03-14" });
    const backwardPlan = await classifyClinicalRawRetirement({ vaultRoot: backwardVault });
    expect(backwardPlan.retirableFileCount).toBe(0);
    expect(backwardPlan.keptFileCounts.unproven_page).toBe(1);

    // 4. An unresolved pinnedEnrichmentJobIds entry fails closed instead of leaving its batch eligible.
    const unresolvedPlan = await classifyClinicalRawRetirement({
      vaultRoot: epicVault,
      pinnedEnrichmentJobIds: new Set(["missing-mailbox-job-id"]),
    });
    expect(unresolvedPlan.unreadablePins).toBe(true);
    expect(unresolvedPlan.retirableFileCount).toBe(0);
  });
});

describe("clinicalPageResourceDigests", () => {
  it("digests each resource's original JSON, skips search diagnostics, and refuses unidentifiable pages", () => {
    const plain = clinicalPageResourceDigests(searchBundle([lab]));
    const withOutcome = clinicalPageResourceDigests(searchBundle([lab, { resourceType: "OperationOutcome", id: "oo-1", issue: [] }]));
    const relexed = clinicalPageResourceDigests(searchBundle([lab]).replace('"value":101', '"value":101.0'));
    expect(plain).toHaveLength(1);
    expect(withOutcome).toEqual(plain);
    expect(relexed).not.toEqual(plain);
    expect(clinicalPageResourceDigests(searchBundle([{ ...lab, id: undefined }]))).toBeNull();
    expect(clinicalPageResourceDigests("{")).toBeNull();
    expect(clinicalPageResourceDigests(searchBundle([]))).toEqual([]);
  });
});
