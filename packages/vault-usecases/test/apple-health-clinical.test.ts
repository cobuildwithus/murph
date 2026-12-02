import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  clinicalRawManifestSchema, hashClinicalFhirBaseUrl, hashClinicalFhirPatientId, isCompleteWholeFamilyClinicalFhirRetrieval,
} from "@murphai/clinical-records";
import { findEventByExternalRef, initializeVault } from "@murphai/core";
import { importAppleHealthClinicalBatch, importClinicalFhirSnapshot } from "@murphai/vault-usecases/clinical-records";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
