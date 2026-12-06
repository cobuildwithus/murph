import { createHash, randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  clinicalRawManifestSchema, hashClinicalFhirBaseUrl, hashClinicalFhirPatientId, isCompleteWholeFamilyClinicalFhirRetrieval,
} from "@murphai/clinical-records";
import { archiveClosedEventLedgerShards, importEventBatch, clinicalChangeRunRef, findEventByExternalRef, initializeVault, readCanonicalEventAvailabilityInterruptible, readClinicalPresentationAliases, readClinicalReviewChanges } from "@murphai/core";
import { checkRepeatedClinicalPage, importAppleHealthClinicalBatch, importClinicalFhirSnapshot, type ClinicalFhirSnapshotImportInput } from "@murphai/vault-usecases/clinical-records";
import { buildJournalView, readMeasurementEntrySource, listCanonicalEntities, listCanonicalEventEntities, listMetricPoints, readVaultRawTolerant, readVaultTolerant, searchVaultRuntime } from "@murphai/query";
import { createBrowserVaultReplica, readBrowserVaultReplicaSource } from "@murphai/query/browser-replica-server";
import { createBrowserVaultQueryClient } from "@murphai/query/browser-replica-client";
import { showEventRecord } from "../src/usecases/provider-event.ts";
import { deleteEventRecord, editEventRecord } from "../src/usecases/event-record-mutations.ts";
import { readExactEventRecord, readPhysicalEventRecord } from "../src/usecases/exact-event-record.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ counting: false, pages: 0 }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readFile: (...args: Parameters<typeof fs.readFile>) => {
    if (io.counting && typeof args[0] === "string" && args[0].includes("/raw/clinical/fhir/") && /page-\d+\.json$/.test(args[0])) io.pages++;
    return fs.readFile(...args);
  } };
});

const chart = {
  sourceBundleHash: "b".repeat(64),
  fhirBaseUrlHash: hashClinicalFhirBaseUrl("https://hospital.example.test/r4"),
  patientIdHash: hashClinicalFhirPatientId("chart-12"),
};
const resource = {
  resourceType: "Observation", id: "historical-height", status: "final", subject: { reference: "Patient/chart-12" },
  effectiveDateTime: "2018-04-11T10:00:00.000Z", meta: { lastUpdated: "2018-04-12T13:00:00.000Z" },
  code: { coding: [{ system: "http://loinc.org", code: "8302-2" }] },
  valueQuantity: { value: 161, system: "http://unitsofmeasure.org", code: "cm" },
};
const enrollmentId = randomUUID();
const acceptedAt = "2026-10-10T19:00:00.000Z";
const r4 = (value: unknown) => ({ release: "R4", resourceJson: JSON.stringify(value) });
const body = (records: unknown[], batchId = randomUUID()) =>
  Buffer.from(JSON.stringify({ schemaVersion: 1, enrollmentId, batchId, clinicalType: "vitalSignRecord", chart, records }));
let vaultRoot: string;
const upload = (bytes: Buffer) => importAppleHealthClinicalBatch({ body: bytes, vaultRoot, acceptedAt, assertCurrent: async () => {} });
const event = (sourceSystem = "apple-health-fhir") => findEventByExternalRef({
  vaultRoot, system: `${sourceSystem}-${sourceSystem === "apple-health-fhir" ? chart.sourceBundleHash : chart.fhirBaseUrlHash}-${chart.patientIdHash}`,
  resourceType: "observation", resourceId: resource.id,
});

beforeEach(async () => {
  vaultRoot = await mkdtemp(path.join(tmpdir(), "apple-clinical-test-"));
  await initializeVault({ vaultRoot, timezone: "UTC", createdAt: acceptedAt });
});
afterEach(async () => {
  await rm(vaultRoot, { recursive: true, force: true });
});

describe("Apple Health through the clinical vault importer", () => {
  it("imports a dated R4 measurement, retains raw evidence, and replays across retries and fresh anchors", async () => {
    const firstBytes = body([r4(resource), { release: "DSTU2" }]);
    const first = await upload(firstBytes);
    expect(first).toMatchObject({ skipped: { dstu2: 1 }, snapshot: { canonical: { createdCount: 1 }, rawFileCount: 2 } });
    if (!first.snapshot) throw new Error("Expected a clinical snapshot");
    const saved = await event();
    expect(saved).toMatchObject({
      kind: "measurement", occurredAt: resource.effectiveDateTime, externalRef: { version: resource.meta.lastUpdated },
      measurements: [{ metric: "body-height", value: 161, unit: "cm" }],
    });
    const manifest = clinicalRawManifestSchema.parse(JSON.parse(await readFile(path.join(vaultRoot, first.snapshot.manifestPath), "utf8")));
    expect(isCompleteWholeFamilyClinicalFhirRetrieval(manifest, "Observation")).toBe(false);
    expect(manifest).toMatchObject({ sourceSystem: "apple-health-fhir", fetchedAt: acceptedAt, grantedScopes: [], completedRetrievalSlices: [],
      retrievalSlices: [{ coverage: "healthkit-anchor" }] });
    expect(clinicalRawManifestSchema.safeParse({ ...manifest, completedRetrievalSlices: [{ queryScopeId: "vitalSignRecord", sliceId: "Observation" }] }).success).toBe(false);
    const file = path.join(vaultRoot, path.dirname(first.snapshot.manifestPath), manifest.resourceFiles[0]!.relativePath);
    expect(await readFile(file, "utf8")).toBe(`[${JSON.stringify(resource)}]`);
    expect((await upload(firstBytes)).snapshot?.receipt).toEqual(first.snapshot.receipt);
    // Same clinical resource, new anchor and batch, HealthKit now omits its sourceURL.
    const redelivered = JSON.parse(body([r4(resource)]).toString());
    delete redelivered.chart.fhirBaseUrlHash;
    expect((await upload(Buffer.from(JSON.stringify(redelivered)))).snapshot?.canonical).toMatchObject({ createdCount: 0, skippedExistingCount: 1 });
    expect(await event()).toEqual(saved);
    redelivered.chart.sourceBundleHash = "e".repeat(64);
    redelivered.batchId = randomUUID();
    expect((await upload(Buffer.from(JSON.stringify(redelivered)))).snapshot?.canonical.createdCount).toBe(1);
  });

  it("holds missing clinical dates and retains unorderable revisions without using a delivery date", async () => {
    const undated = { ...resource, effectiveDateTime: undefined };
    const first = await upload(body([r4(undated)]));
    expect(first.snapshot).toMatchObject({ reviewDecisionCount: 1, canonical: { createdCount: 0 } });
    expect(await event()).toBeNull();
    const unversioned = { ...resource, id: "missing-revision", meta: { versionId: "17" } };
    const next = await upload(body([r4(unversioned)]));
    expect(next).toMatchObject({ skipped: { unorderableRevision: 1 }, snapshot: { rawFileCount: 2, reviewDecisionCount: 1, executableDecisionCount: 0 } });
    expect(await upload(body([{ release: "DSTU2" }, { release: "unknown" }]))).toMatchObject({
      skipped: { dstu2: 1, unknownRelease: 1 }, snapshot: null,
    });
  });

  it("groups a laboratory result and its report into separate raw pages with their own FHIR dates", async () => {
    const lab = { ...resource, id: "assay", code: { text: "Synthetic assay" }, valueQuantity: undefined,
      valueString: "Undetected", category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "laboratory" }] }] };
    const report = { resourceType: "DiagnosticReport", id: "report", status: "final", subject: resource.subject, meta: resource.meta,
      code: { text: "Synthetic panel" }, issued: "2018-04-12T08:00:00.000Z", conclusion: "Synthetic panel complete." };
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, enrollmentId, batchId: randomUUID(), clinicalType: "labResultRecord", chart, records: [r4(lab), r4(report)] }));
    expect((await upload(bytes)).snapshot).toMatchObject({ rawFileCount: 3, labResultCount: 1, canonical: { createdCount: 2 } });
    const system = `apple-health-fhir-${chart.sourceBundleHash}-${chart.patientIdHash}`;
    expect(await findEventByExternalRef({ vaultRoot, system, resourceType: "observation", resourceId: lab.id }))
      .toMatchObject({ kind: "test", occurredAt: lab.effectiveDateTime });
    expect(await findEventByExternalRef({ vaultRoot, system, resourceType: "diagnostic-report", resourceId: report.id }))
      .toMatchObject({ kind: "test", occurredAt: report.issued, reportedAt: report.issued });
  });

  it("protects newer Apple revisions and preserves direct SMART provenance through an Apple withdrawal", async () => {
    const slice = { coverage: "whole-family" as const, queryFingerprint: "c".repeat(64), resourceType: "Observation" as const,
      queryScopeId: "vitals", sliceId: "whole" };
    await importClinicalFhirSnapshot({ vaultRoot, connectionId: "direct-chart", retrievalJobId: "first-read", fetchedAt: acceptedAt,
      fhirBaseUrlHash: chart.fhirBaseUrlHash, patientIdHash: chart.patientIdHash, sourceSystem: "epic-fhir",
      retrievalProtocol: "query-slices-v2", requestedScopes: [], grantedScopes: [],
      retrievalSlices: [slice], completedRetrievalSlices: [{ queryScopeId: slice.queryScopeId, sliceId: slice.sliceId }],
      pages: [{ ...slice, content: JSON.stringify(resource) }] });
    const epic = await event("epic-fhir");
    expect(epic).toMatchObject({ kind: "measurement" });
    await upload(body([r4(resource)]));
    const newer = { ...resource, valueQuantity: { ...resource.valueQuantity, value: 163 }, meta: { lastUpdated: "2022-02-01T10:00:00Z" } };
    expect((await upload(body([r4(newer)]))).snapshot?.canonical.supersededCount).toBe(1);
    await upload(body([r4(resource)]));
    const unordered = await upload(body([r4({ ...resource, status: "entered-in-error", meta: undefined })]));
    expect(unordered.snapshot?.executableDecisionCount).toBe(0);
    await expect(upload(body([r4({ ...newer, valueQuantity: resource.valueQuantity })]))).rejects.toThrow();
    expect(await event()).toMatchObject({ measurements: [{ value: 163 }] });
    await upload(body([r4({ ...resource, status: "entered-in-error", meta: { lastUpdated: "2022-02-02T10:00:00Z" } })]));
    expect(await event()).toBeNull();
    expect(await event("epic-fhir")).toEqual(epic);
  });

  it("enforces the consumer's authority fence before storing evidence", async () => {
    const batchId = randomUUID();
    const assertCurrent = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("generation revoked"));
    await expect(importAppleHealthClinicalBatch({ vaultRoot, acceptedAt, body: body([r4(resource)], batchId), assertCurrent })).rejects.toThrow("generation revoked");
    expect(assertCurrent.mock.calls).toEqual([[enrollmentId], [enrollmentId]]);
    const manifest = path.join(vaultRoot, "raw", "clinical", "fhir", `apple-health-${chart.sourceBundleHash}`, batchId, "manifest.json");
    await expect(readFile(manifest)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await event()).toBeNull();
  });

  it("preserves a linked document as evidence without dereferencing the attachment", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network access"));
    try {
      const attachment = { contentType: "application/pdf", url: "https://documents.example.test/binary/17" };
      const document = { resourceType: "DocumentReference", id: "report-6", status: "current", docStatus: "final",
        date: resource.effectiveDateTime, meta: resource.meta, subject: resource.subject, content: [{ attachment }] };
      const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, enrollmentId, batchId: randomUUID(), clinicalType: "clinicalNoteRecord", chart, records: [r4(document)] }));
      const { snapshot } = await upload(bytes);
      expect(snapshot?.rawFileCount).toBe(2);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });
});

const slice = { coverage: "whole-family" as const, queryFingerprint: "c".repeat(64), resourceType: "Observation" as const,
  queryScopeId: "vitals", sliceId: "whole" };

function directInput(values: unknown[], runId = randomUUID(), patientIdHash = chart.patientIdHash, original = true): ClinicalFhirSnapshotImportInput {
  return { vaultRoot, connectionId: "synthetic-direct", retrievalJobId: runId + "-batch-0",
    batch: { runId, index: 0 }, generation: 1, assertCurrent: async () => {},
    ...(original && { evidenceRepresentation: "original-json-v1" as const }),
    fetchedAt: acceptedAt, fhirBaseUrlHash: chart.fhirBaseUrlHash, patientIdHash, sourceSystem: "epic-fhir",
    retrievalProtocol: "query-slices-v2", requestedScopes: [], grantedScopes: [],
    retrievalSlices: [slice], completedRetrievalSlices: [], pages: [{ ...slice,
      content: JSON.stringify({ resourceType: "Bundle", entry: values.map(value => ({ resource: value })) }) }] };
}

function direct(...args: Parameters<typeof directInput>) {
  return importClinicalFhirSnapshot(directInput(...args));
}

const correction = { ...resource, valueQuantity: { ...resource.valueQuantity, value: 168 }, meta: { lastUpdated: "2021-03-03T10:00:00Z" } };
const withdrawal = { ...resource, status: "entered-in-error", meta: { lastUpdated: "2022-03-03T10:00:00Z" } };

describe("verified cross-source clinical presentation", () => {
  it.each(["apple", "direct"])("freezes both arrivals and projects one parent when %s arrives first", async order => {
    const bytes = body([r4(resource)]);
    const run = randomUUID();
    const apple = async () => (await upload(bytes)).snapshot!;
    const smart = () => direct([resource], run);
    const [first, second] = order === "apple" ? [await apple(), await smart()] : [await smart(), await apple()];
    expect([first.canonical.createdCount, second.canonical.createdCount]).toEqual([1, 0]);
    expect(second.receipt.witnesses?.length).toBe(1);
    expect(second.receipt.presentation?.visibleChanges.length).toBe(0);
    expect((await smart()).canonical.createdCount).toBe(order === "direct" ? 1 : 0);
    expect((await apple()).canonical.createdCount).toBe(order === "apple" ? 1 : 0);
    const a = (await event())!.id;
    const d = (await event("epic-fhir"))!.id;
    const input = { vault: vaultRoot, entityLabel: "event", lookup: a };
    expect((await readExactEventRecord(input)).event.id === d).toBe(true);
    expect((await readPhysicalEventRecord(input)).event.id === a).toBe(true);
    expect((await readVaultRawTolerant(vaultRoot)).events.length).toBe(2);
    expect((await readVaultTolerant(vaultRoot)).events.length).toBe(1);
    expect((await listCanonicalEventEntities(vaultRoot, { kinds: ["measurement"] })).length).toBe(1);
    expect((await listCanonicalEntities(vaultRoot, { families: ["event"] })).length).toBe(1);
    const browser = createBrowserVaultQueryClient(await createBrowserVaultReplica({
      ...await readBrowserVaultReplicaSource(vaultRoot), sourceBundleHash: "a".repeat(64),
    }));
    expect(browser.entities.get(a)?.id === d).toBe(true);
    expect(browser.search("measurement", { families: ["event"] }).length).toBe(1);
    expect((await searchVaultRuntime(vaultRoot, "measurement", { recordTypes: ["event"] })).hits.length).toBe(1);
    expect((await listMetricPoints(vaultRoot)).filter(p => p.metricKey === "body-height").length).toBe(1);
  });

  it("keeps direct authority across correction, divergent Apple evidence, withdrawal and reinstatement", async () => {
    await upload(body([r4(resource)]));
    await direct([resource]);
    const a = (await event())!.id;
    expect((await direct([correction])).canonical.supersededCount).toBe(1);
    const divergence = { ...correction, valueQuantity: resource.valueQuantity };
    const sameRevision = (await upload(body([r4({ ...resource, valueQuantity: correction.valueQuantity })]))).snapshot!;
    expect([sameRevision.canonical.createdCount, sameRevision.reviewDecisionCount]).toEqual([0, 1]);
    const held = (await upload(body([r4(divergence)]))).snapshot!;
    expect([held.canonical.supersededCount, held.reviewDecisionCount]).toEqual([0, 1]);
    expect((await direct([withdrawal])).canonical.retractedCount).toBe(1);
    await upload(body([r4(resource)]));
    expect((await readClinicalPresentationAliases(vaultRoot)).get(a)).toBeNull();
    expect((await readCanonicalEventAvailabilityInterruptible({ vaultRoot })).latestBodyMeasurementOccurredAt).toBeNull();
    expect((await listCanonicalEntities(vaultRoot, { families: ["event"] })).length).toBe(0);
    const restored = await direct([{ ...correction, meta: { lastUpdated: "2024-01-01T10:00:00Z" } }]);
    expect(restored.receipt.presentation?.visibleChanges.length).toBe(1);
    expect((await readClinicalPresentationAliases(vaultRoot)).get(a) === (await event("epic-fhir"))?.id).toBe(true);
  });

  it("presents the correction when a prior direct revision is first corroborated by a late Apple batch", async () => {
    await direct([resource]);
    const updated = await direct([correction]);
    expect(updated.canonical.supersededCount).toBe(1);
    const late = (await upload(body([r4(resource)]))).snapshot!;
    expect(late.receipt.witnesses?.length).toBe(1);
    expect(late.canonical.createdCount).toBe(0);
    const points = (await listMetricPoints(vaultRoot)).filter(p => p.metricKey === "body-height");
    expect(points.map(p => p.value)).toEqual([168]);
  });

  it("discovers a historical direct revision in the archive after withdrawal and fails closed on a corrupt named page after restore", async () => {
    await direct([resource]);
    await direct([withdrawal]);
    await archiveClosedEventLedgerShards({ vaultRoot, now: new Date("2031-08-01T00:00:00Z") });
    const late = (await upload(body([r4(resource)]))).snapshot!;
    const a = (await event())!.id;
    expect(late.canonical.createdCount).toBe(0);
    const witness = late.receipt.witnesses?.[0];
    expect(Boolean(witness)).toBe(true);
    const restored = await mkdtemp(path.join(tmpdir(), "clinical-restored-"));
    try {
      for (const name of ["ledger", "raw"]) await cp(path.join(vaultRoot, name), path.join(restored, name), { recursive: true });
      expect((await readClinicalPresentationAliases(restored)).get(a)).toBeNull();
      await writeFile(path.join(restored, witness!.direct.rawRef), "[]");
      expect((await readClinicalPresentationAliases(restored)).get(a)).toBeNull();
    } finally { await rm(restored, { recursive: true, force: true }); }
  });

  it("reattests live evidence after a cold restore and withholds a damaged match", async () => {
    await direct([resource]);
    const paired = (await upload(body([r4(resource)]))).snapshot!;
    const a = (await event())!.id;
    const d = (await event("epic-fhir"))!.id;
    const restored = await mkdtemp(path.join(tmpdir(), "clinical-cold-"));
    try {
      for (const name of ["ledger", "raw"]) await cp(path.join(vaultRoot, name), path.join(restored, name), { recursive: true });
      expect((await readClinicalPresentationAliases(restored)).get(a) === d).toBe(true);
      await writeFile(path.join(restored, paired.receipt.witnesses![0]!.apple.rawRef), "[]");
      expect((await readClinicalPresentationAliases(restored)).get(a)).toBeNull();
      expect((await readVaultTolerant(restored)).events.filter(e => e.primaryLookupId === a).length).toBe(0);
    } finally { await rm(restored, { recursive: true, force: true }); }
  });

  it.each([true, false])("binds explicit-base no-op evidence with direct already present %s", async directFirst => {
    const missing = JSON.parse(body([r4(resource)]).toString());
    delete missing.chart.fhirBaseUrlHash;
    await upload(Buffer.from(JSON.stringify(missing)));
    if (directFirst) await direct([resource]);
    expect((await readClinicalPresentationAliases(vaultRoot)).size).toBe(0);
    expect((await listCanonicalEntities(vaultRoot, { families: ["event"] })).length).toBe(directFirst ? 2 : 1);
    const next = (await upload(body([r4(resource)]))).snapshot!;
    expect(next.canonical.createdCount).toBe(0);
    expect(next.receipt.binding?.parents.length).toBe(1);
    if (!directFirst) await direct([resource]);
    expect((await listCanonicalEntities(vaultRoot, { families: ["event"] })).length).toBe(1);
    expect((await readClinicalPresentationAliases(vaultRoot)).size).toBe(1);
    missing.batchId = randomUUID();
    const repeat = (await upload(Buffer.from(JSON.stringify(missing)))).snapshot!;
    expect([repeat.canonical.createdCount, repeat.reviewDecisionCount, repeat.receipt.binding?.parents.length]).toEqual([0, 0, 0]);
  });

  it("keeps distinct id, patient, and unverified conflicting content independently visible", async () => {
    await upload(body([r4(resource)]));
    await direct([{ ...resource, id: "other" }, { ...resource, valueQuantity: { ...resource.valueQuantity, value: 170 } }]);
    await direct([{ ...resource, subject: { reference: "Patient/other" } }], randomUUID(), hashClinicalFhirPatientId("other"));
    expect((await readClinicalPresentationAliases(vaultRoot)).size).toBe(0);
    expect((await readVaultTolerant(vaultRoot)).events.length).toBe(4);
  });

  it("uses physical authority for real edits and deletes through the prior Apple id", async () => {
    await upload(body([r4(resource)]));
    await direct([resource]);
    const a = (await event())!.id;
    const d = await event("epic-fhir");
    const input = { vault: vaultRoot, entityLabel: "measurement", lookup: a };
    await editEventRecord({ ...input, set: ["note=Member detail", "measurements.0.value=172"], clear: ["externalRef"], expectedRevision: 1 });
    const physical = (await readPhysicalEventRecord(input)).event;
    expect(physical.kind === "measurement" && physical.measurements[0]?.value === 172 && physical.note === "Member detail").toBe(true);
    const detail = await showEventRecord(vaultRoot, a);
    const context = detail.sourceContext?.entity.data;
    expect(context && "note" in context && context.note === "Member detail").toBe(true);
    expect((await readExactEventRecord(input)).event.id === d?.id).toBe(true);
    await expect(deleteEventRecord({ ...input, expectedRevision: 1 })).rejects.toMatchObject({ code: "conflict" });
    await deleteEventRecord({ ...input, expectedRevision: 2 });
    expect(JSON.stringify(await event("epic-fhir")) === JSON.stringify(d)).toBe(true);
  });

  it("counts only named page reads for discovery and no raw reads on warm queries", async () => {
    for (let i = 0; i < 8; i++) await direct([{ ...resource, id: "unrelated-" + i }]);
    await direct([resource]);
    io.pages = 0;
    io.counting = true;
    try {
      await upload(body([r4(resource)]));
      expect(io.pages).toBe(2);
      await listCanonicalEntities(vaultRoot, { families: ["event"] });
      await listMetricPoints(vaultRoot);
      io.pages = 0;
      const full = await listCanonicalEntities(vaultRoot, { families: ["event"] });
      await readMeasurementEntrySource(vaultRoot, ["measurement"], {});
      await searchVaultRuntime(vaultRoot, "measurement");
      await listMetricPoints(vaultRoot);
      expect(full.length).toBe(9);
      expect(io.pages).toBe(0);
    } finally { io.counting = false; }
  });

  it("yields an incomplete availability refresh during a cold receipt scan and never opens proof pages before a reply", async () => {
    await upload(body([r4(resource)]));
    const runId = "synthetic-no-change-history";
    const receipts = Array.from({ length: 96 }, (_, batch) => JSON.stringify({
      schema: "murph.clinical-change-receipt.v1", changes: [], identity: {
        connectionId: "synthetic-direct", runId, unit: { kind: "retrieval", batch }, inputDigest: "0".repeat(64),
      },
    }));
    await writeFile(path.join(vaultRoot, "ledger/clinical-change-receipts", clinicalChangeRunRef(runId) + ".jsonl"), receipts.join("\n") + "\n");
    let steps = 0;
    const limited = await readCanonicalEventAvailabilityInterruptible({ vaultRoot, shouldContinue: () => ++steps <= 32 });
    expect(limited.interrupted).toBe(true);
    expect(steps).toBe(33);
    expect((await readCanonicalEventAvailabilityInterruptible({ vaultRoot })).latestBodyMeasurementOccurredAt).toBeTruthy();
    await direct([resource]);
    await direct([withdrawal]);
    io.pages = 0;
    io.counting = true;
    try {
      const result = await readCanonicalEventAvailabilityInterruptible({ vaultRoot });
      expect(result.interrupted).toBe(false);
      expect(result.latestBodyMeasurementOccurredAt).toBeNull();
      expect(io.pages).toBe(0);
    } finally { io.counting = false; }
  });

  it("finishes raw-only staging exactly once and preserves the original receipt on redelivery", async () => {
    await direct([resource]);
    const bytes = body([r4(resource)]);
    let calls = 0;
    await expect(importAppleHealthClinicalBatch({ body: bytes, vaultRoot, acceptedAt, assertCurrent: async () => {
      if (++calls === 3) throw new Error("Synthetic interruption after raw staging");
    } })).rejects.toThrow("Synthetic interruption");
    expect(await event()).toBeNull();
    expect((await readClinicalPresentationAliases(vaultRoot)).size).toBe(0);
    const outcome = (await upload(bytes)).snapshot!;
    expect(outcome.receipt.witnesses?.length).toBe(1);
    expect(outcome.canonical.createdCount).toBe(0);
    expect(JSON.stringify((await upload(bytes)).snapshot?.receipt) === JSON.stringify(outcome.receipt)).toBe(true);
  });

  it("applies a cross-kind correction before kind, lab, journal, search and metric derivation", async () => {
    await direct([resource]);
    await upload(body([r4(resource)]));
    const oldId = (await event())!.id;
    const lab = { ...correction, valueQuantity: undefined, code: { text: "Synthetic panel" },
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "laboratory" }] }],
      component: [{ code: { text: "Copper" }, valueString: "Pending" }, { code: { text: "Zinc" }, valueString: "Pending" }] };
    const updated = await direct([lab]);
    expect(updated.receipt.presentation?.visibleChanges.length).toBe(1);
    expect((await readMeasurementEntrySource(vaultRoot, ["measurement"], {})).records.length).toBe(0);
    const source = await readBrowserVaultReplicaSource(vaultRoot);
    const client = createBrowserVaultQueryClient(await createBrowserVaultReplica({ ...source, sourceBundleHash: "b".repeat(64) }));
    expect(client.entities.get(oldId)?.kind).toBe("test");
    expect(client.entities.list({ families: ["event"] }).length).toBe(1);
    expect(client.labResults.list().length).toBe(2);
    expect(client.search("test", { families: ["event"] }).length).toBe(1);
    const journal = buildJournalView(source.vault, source.metricPoints, { asOf: resource.effectiveDateTime, windowDays: 1 });
    expect(journal.eventCount).toBe(1);
    expect((await listMetricPoints(vaultRoot)).some(p => p.metricKey === "body-height")).toBe(false);
  });

  it("keeps a manually imported SMART namespace outside issuer authority", async () => {
    const manual = { kind: "measurement", source: "import", occurredAt: resource.effectiveDateTime, title: "Height",
      measurements: [{ metric: "body-height", unit: "cm", value: 161 }],
      externalRef: { system: "epic-fhir-" + chart.fhirBaseUrlHash + "-" + chart.patientIdHash, resourceType: "observation",
        resourceId: resource.id, version: resource.meta.lastUpdated } };
    await importEventBatch({ vaultRoot, apply: true, payloads: [manual] });
    const apple = (await upload(body([r4(resource)]))).snapshot!;
    expect(apple.canonical.createdCount).toBe(1);
    expect(apple.receipt.witnesses).toBeUndefined();
    expect((await readVaultTolerant(vaultRoot)).events.length).toBe(2);
  });

  it("requires a fresh original-token SMART retrieval to corroborate a historical direct event", async () => {
    const legacy = await importClinicalFhirSnapshot(directInput([resource], randomUUID(), chart.patientIdHash, false), 0);
    expect(legacy.receipt.binding).toBeUndefined();
    const apple = (await upload(body([r4(resource)]))).snapshot!;
    expect(apple.receipt.witnesses).toBeUndefined();
    expect((await readVaultTolerant(vaultRoot)).events.length).toBe(2);
    const freshInput = { ...directInput([resource]), fetchedAt: "2026-10-11T19:00:00.000Z" };
    expect(await checkRepeatedClinicalPage(freshInput, 0)).toBeNull();
    const fresh = await importClinicalFhirSnapshot(freshInput, 0);
    expect(fresh.canonical.createdCount).toBe(0);
    expect(fresh.receipt.witnesses?.length).toBe(1);
    const repeat = await checkRepeatedClinicalPage({ ...directInput([resource]), fetchedAt: "2026-10-12T19:00:00.000Z" }, 0);
    expect(repeat?.counts.rawFileCount).toBe(0);
    const restored = await mkdtemp(path.join(tmpdir(), "clinical-repeat-restore-"));
    try {
      for (const dir of ["ledger", "raw"]) await cp(path.join(vaultRoot, dir), path.join(restored, dir), { recursive: true });
      expect((await readVaultTolerant(restored)).events.length).toBe(1);
      expect((await readClinicalPresentationAliases(restored)).size).toBe(1);
    } finally { await rm(restored, { recursive: true, force: true }); }
  });

  it.each([["precision", 2, 0], ["duplicate-key", 2, 0], ["modifier", 1, 1]] as const)(
    "keeps original %s differences out of proof and preserves the parser's disposition", async (difference, eventCount, reviewCount) => {
      await direct([resource]);
      const text = JSON.stringify(resource);
      const variants = {
        precision: text.replace('"value":161', '"value":161.0000000000000000001'),
        "duplicate-key": text.replace('"status":"final"', '"statu\\u0073":"final","status":"final"'),
        modifier: JSON.stringify({ ...resource, modifierExtension: [{ url: "urn:synthetic:adjusted", valueBoolean: true }] }),
      };
      const result = (await upload(body([{ release: "R4", resourceJson: variants[difference] }]))).snapshot!;
      expect(result.receipt.witnesses).toBeUndefined();
      expect(result.reviewDecisionCount).toBe(reviewCount);
      expect((await readVaultTolerant(vaultRoot)).events.length).toBe(eventCount);
    },
  );

  it("requires an unambiguous issuer for an Apple lineage", async () => {
    await upload(body([r4(resource)]));
    const other = JSON.parse(body([r4(resource)]).toString());
    other.chart.fhirBaseUrlHash = hashClinicalFhirBaseUrl("https://other.example/r4");
    await upload(Buffer.from(JSON.stringify(other)));
    const smart = await direct([resource]);
    expect(smart.receipt.witnesses).toBeUndefined();
    expect((await readVaultTolerant(vaultRoot)).events.length).toBe(2);
  });

  it("adds a directly retrieved document's first visible content and keeps its own dependent findings", async () => {
    const doc = { resourceType: "DocumentReference", id: "report", status: "current", docStatus: "final", date: resource.effectiveDateTime,
      meta: resource.meta, subject: resource.subject, content: [{ attachment: { contentType: "text/plain", url: "Binary/report" } }] };
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, enrollmentId, batchId: randomUUID(), clinicalType: "clinicalNoteRecord", chart, records: [r4(doc)] }));
    expect((await upload(bytes)).snapshot?.canonical.createdCount).toBe(0);
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    const page = JSON.stringify({ resourceType: "Bundle", entry: [{ resource: doc }] });
    const text = "Synthetic visit report.";
    const sha256 = digest(text);
    const relativePath = "attachments/" + sha256 + ".bin";
    const scope = { ...slice, resourceType: "DocumentReference" as const };
    const runId = randomUUID();
    const imported = await importClinicalFhirSnapshot({ vaultRoot, connectionId: "direct-docs", retrievalJobId: runId + "-batch-0",
      batch: { runId, index: 0 }, generation: 1, assertCurrent: async () => {}, evidenceRepresentation: "original-json-v1",
      fetchedAt: acceptedAt, fhirBaseUrlHash: chart.fhirBaseUrlHash, patientIdHash: chart.patientIdHash, sourceSystem: "epic-fhir",
      retrievalProtocol: "query-slices-v2", requestedScopes: [], grantedScopes: [], retrievalSlices: [scope], completedRetrievalSlices: [],
      pages: [{ ...scope, content: page }], attachments: [{ relativePath, contentBase64: Buffer.from(text).toString("base64") }],
      documentAttachments: [{ status: "downloaded", resourceType: "DocumentReference", resourceId: doc.id, attachmentIndex: 0,
        parentPageSha256: digest(page), relativePath, mediaType: "text/plain", byteLength: Buffer.byteLength(text), sha256 }] });
    expect(imported.receipt.witnesses?.length).toBe(1);
    expect(imported.canonical.createdCount).toBe(1);
    expect(imported.receipt.presentation?.visibleChanges.length).toBe(1);
    const parent = imported.receipt.changes[0]!.externalRef;
    await importEventBatch({ vaultRoot, apply: true, decisions: [{ action: "upsert", sourceParent: parent, payload: {
      kind: "measurement", source: "import", title: "Extracted height", occurredAt: resource.effectiveDateTime,
      measurements: [{ metric: "body-height", unit: "cm", value: 161 }], externalRef: { ...parent, facet: "document-extraction-height" },
    } }] });
    expect((await readVaultTolerant(vaultRoot)).events.length).toBe(2);
  });

  it("keeps both blood pressure components in a single shared parent", async () => {
    const code = (code: string) => ({ coding: [{ system: "http://loinc.org", code }] });
    const pressure = { ...resource, code: code("85354-9"), valueQuantity: undefined,
      component: [["8480-6", 116], ["8462-4", 76]].map(([id, value]) => ({
        code: code(String(id)), valueQuantity: { value, system: "http://unitsofmeasure.org", code: "mm[Hg]" },
      })) };
    await direct([pressure]);
    const apple = (await upload(body([r4(pressure)]))).snapshot!;
    expect(apple.canonical.createdCount).toBe(0);
    expect(apple.receipt.witnesses?.length).toBe(1);
    expect((await listMetricPoints(vaultRoot)).filter(point => point.metricKey.endsWith("blood-pressure")).length).toBe(2);
  });

  it("only offers the real current change to a mixed daily review", async () => {
    await upload(body([r4(resource)]));
    const run = randomUUID();
    const result = await direct([resource, { ...resource, id: "another" }], run);
    expect(result.receipt.changes.length).toBe(2);
    const visible = await readClinicalReviewChanges(vaultRoot, clinicalChangeRunRef(run));
    expect(visible.items.length).toBe(1);
    expect(visible.items[0]?.eventId === result.receipt.presentation?.visibleChanges[0]?.eventId).toBe(true);
  });
});
