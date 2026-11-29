import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { hashClinicalFhirBaseUrl, hashClinicalFhirPatientId, type ClinicalDocumentExtractionOutput } from "@murphai/clinical-records";
import { initializeVault } from "@murphai/core";
import { listCanonicalEntities } from "@murphai/query";
import { afterEach, describe, expect, it } from "vitest";

import { applyClinicalEnrichmentProposals, enqueueClinicalEnrichment, persistClinicalEnrichmentProposals, planClinicalExtractionUnits, readClinicalEnrichmentStatus, readNextClinicalEnrichment } from "../src/clinical-enrichment.js";
import { importClinicalFhirSnapshot } from "../src/clinical-records.js";

// A provider that sends no `meta.lastUpdated` dates every resource by the
// retrieval that read it, so each daily sync is a later read of the same source.
const roots: string[] = [];
const documentDate = "2020-03-12T12:00:00.000Z";
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const empty: ClinicalDocumentExtractionOutput = { status: "complete", records: [] };
const heartRate = { status: "complete" as const, records: [{ dateBasis: "document" as const, dateEvidence: documentDate,
  payload: { kind: "measurement" as const, occurredAt: documentDate, title: "Synthetic heart rate", note: null, measurements: [{ metric: "heart-rate" as const, value: 70, unit: "bpm" }] } }] };

afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function vault() {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "clinical-document-reread-"));
  roots.push(vaultRoot);
  await initializeVault({ vaultRoot, timezone: "UTC", createdAt: documentDate });
  return vaultRoot;
}

type Download = { status: "downloaded"; body: string; mediaType: string } | { status: "unavailable" };

async function retrieve(vaultRoot: string, retrievalJobId: string, fetchedAt: string, download: Download) {
  const content = JSON.stringify({ resourceType: "Bundle", type: "searchset", entry: [{ resource: {
    resourceType: "DocumentReference", id: "synthetic-document", status: "current", date: documentDate,
    subject: { reference: "Patient/synthetic-patient" },
    content: [{ attachment: { contentType: download.status === "downloaded" ? download.mediaType : "text/html", url: "Binary/synthetic-document" } }],
  } }] });
  const bytes = download.status === "downloaded" ? Buffer.from(download.body) : null;
  const identity = { parentPageSha256: digest(content), resourceType: "DocumentReference", resourceId: "synthetic-document", attachmentIndex: 0 } as const;
  const relativePath = bytes ? `attachments/${digest(bytes)}.bin` : null;
  const imported = await importClinicalFhirSnapshot({
    vaultRoot, connectionId: "synthetic-connection", retrievalJobId, retrievalProtocol: "query-slices-v2",
    sourceSystem: "epic-fhir", fetchedAt,
    fhirBaseUrlHash: hashClinicalFhirBaseUrl("https://ehr.example.test/fhir"), patientIdHash: hashClinicalFhirPatientId("synthetic-patient"),
    requestedScopes: ["patient/DocumentReference.read"], grantedScopes: ["patient/DocumentReference.read"],
    retrievalSlices: [{ queryScopeId: "documentreference", sliceId: "whole", resourceType: "DocumentReference", coverage: "whole-family", queryFingerprint: "a".repeat(64) }],
    completedRetrievalSlices: [{ queryScopeId: "documentreference", sliceId: "whole" }],
    pages: [{ queryScopeId: "documentreference", sliceId: "whole", resourceType: "DocumentReference", content }],
    documentAttachments: [bytes && relativePath && download.status === "downloaded"
      ? { ...identity, status: "downloaded", relativePath, sha256: digest(bytes), byteLength: bytes.length, mediaType: download.mediaType }
      : { ...identity, status: "unavailable", errorCode: "synthetic_unavailable" }],
    attachments: bytes && relativePath ? [{ relativePath, contentBase64: bytes.toString("base64") }] : [],
  });
  const { jobId } = await enqueueClinicalEnrichment({ vaultRoot, manifestPath: imported.manifestPath, manifestSha256: imported.manifestSha256,
    keptAttachments: imported.keptDocumentAttachments });
  return { imported, jobId, sha256: bytes ? digest(bytes) : null };
}

async function extractAndApply(vaultRoot: string, retrieval: Awaited<ReturnType<typeof retrieve>>) {
  expect(await readNextClinicalEnrichment({ vaultRoot, jobId: retrieval.jobId })).toMatchObject({ status: "extract" });
  await persistClinicalEnrichmentProposals({ vaultRoot, jobId: retrieval.jobId, sourceSha256: retrieval.sha256!, page: 1, totalPages: 1,
    outputs: { labs: empty, measurements: heartRate, history: empty } });
  return applyClinicalEnrichmentProposals({ vaultRoot, jobId: retrieval.jobId });
}

const liveFacts = async (vaultRoot: string) =>
  (await listCanonicalEntities(vaultRoot, { family: "event", kinds: ["measurement"], limit: 10 }))
    .map((entity) => ({ id: entity.entityId, version: (entity.attributes.externalRef as { version?: string } | undefined)?.version }));
const countPlanned = async (vaultRoot: string, jobId: string) =>
  (await planClinicalExtractionUnits({ vaultRoot, limit: 10, countPages: async () => 1 })).filter((unit) => unit.jobId === jobId).length;

const html = (body: string): Download => ({ status: "downloaded", mediaType: "text/html", body: `<html><body><p>${body}</p></body></html>` });
// A generated clinical summary: its identifiers and timestamps are attributes
// stamped at each download, so the bytes differ while the text does not.
const summary = (generated: string, body = "Heart rate 70 bpm."): Download => ({ status: "downloaded", mediaType: "application/xml",
  body: `<?xml version="1.0" encoding="UTF-8"?><ClinicalDocument><id root="${generated}"/><effectiveTime value="${generated.slice(0, 8)}"/><section><text>${body}</text></section></ClinicalDocument>` });

describe("later retrievals of unchanged clinical documents", () => {
  it.each([
    { name: "the same bytes", first: html("Heart rate 70 bpm."), later: html("Heart rate 70 bpm.") },
    { name: "regenerated markup with the same text", first: summary("20261125061300"), later: summary("20261129210000") },
  ])("keeps the document, its facts and its extraction for $name", async ({ first, later }) => {
    const vaultRoot = await vault();
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", "2026-11-25T06:13:00.000Z", first);
    expect(initial.imported.canonical).toMatchObject({ createdCount: 1 });
    expect(await extractAndApply(vaultRoot, initial)).toMatchObject({ counts: { created: 1, held: 0 } });
    const facts = await liveFacts(vaultRoot);
    expect(facts).toEqual([{ id: expect.any(String), version: "2026-11-25T06:13:00.000Z" }]);

    const reread = await retrieve(vaultRoot, "synthetic-retrieval-2", "2026-11-29T21:00:00.000Z", later);
    expect(reread.imported.canonical).toMatchObject({ applied: false, createdCount: 0, supersededCount: 0, retractedCount: 0 });
    expect(reread.imported.keptDocumentAttachments).toEqual([{ attachmentIndex: 0, sha256: initial.sha256, mediaType: later.status === "downloaded" ? later.mediaType : "" }]);
    // Nothing to extract and nothing to apply: the kept revision's facts stand.
    expect(await countPlanned(vaultRoot, reread.jobId)).toBe(0);
    expect(await readNextClinicalEnrichment({ vaultRoot, jobId: reread.jobId })).toMatchObject({ status: "advance" });
    expect(await readClinicalEnrichmentStatus({ vaultRoot, jobId: reread.jobId })).toMatchObject({ status: "complete", counts: { created: 0, existing: 1, held: 0, documents: 1 } });
    expect(await liveFacts(vaultRoot)).toEqual(facts);
  });

  it.each([
    { name: "changed text", later: html("Heart rate 64 bpm.") },
    { name: "changed text in regenerated markup", later: summary("20261129210000", "Heart rate 64 bpm.") },
  ])("rebuilds the document's facts from the new bytes for $name", async ({ later }) => {
    const vaultRoot = await vault();
    const first = later.status === "downloaded" && later.mediaType === "application/xml" ? summary("20261125061300") : html("Heart rate 70 bpm.");
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", "2026-11-25T06:13:00.000Z", first);
    await extractAndApply(vaultRoot, initial);
    const changed = await retrieve(vaultRoot, "synthetic-retrieval-2", "2026-11-29T21:00:00.000Z", later);
    expect(changed.imported.canonical).toMatchObject({ supersededCount: 1, retractedCount: 1 });
    expect(changed.imported.keptDocumentAttachments).toEqual([]);
    expect(await liveFacts(vaultRoot)).toEqual([]);
    expect(await extractAndApply(vaultRoot, changed)).toMatchObject({ counts: { created: 1 } });
    expect(await liveFacts(vaultRoot)).toEqual([{ id: expect.any(String), version: "2026-11-29T21:00:00.000Z" }]);
  });

  it("derives a document whose earlier download failed once it downloads", async () => {
    const vaultRoot = await vault();
    await retrieve(vaultRoot, "synthetic-retrieval-1", "2026-11-25T06:13:00.000Z", { status: "unavailable" });
    const downloaded = await retrieve(vaultRoot, "synthetic-retrieval-2", "2026-11-29T21:00:00.000Z", html("Heart rate 70 bpm."));
    expect(downloaded.imported.canonical).toMatchObject({ supersededCount: 1 });
    expect(await extractAndApply(vaultRoot, downloaded)).toMatchObject({ counts: { created: 1 } });
  });

  it("keeps the document but extracts again when its earlier extraction never finished", async () => {
    const vaultRoot = await vault();
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", "2026-11-25T06:13:00.000Z", html("Heart rate 70 bpm."));
    expect(await readNextClinicalEnrichment({ vaultRoot, jobId: initial.jobId })).toMatchObject({ status: "extract" });
    const reread = await retrieve(vaultRoot, "synthetic-retrieval-2", "2026-11-29T21:00:00.000Z", html("Heart rate 70 bpm."));
    expect(reread.imported.canonical).toMatchObject({ supersededCount: 0, retractedCount: 0 });
    expect(reread.imported.keptDocumentAttachments).toHaveLength(1);
    expect(await countPlanned(vaultRoot, reread.jobId)).toBe(1);
    expect(await extractAndApply(vaultRoot, reread)).toMatchObject({ counts: { created: 1 } });
    // The new facts bind to the later read, which core accepts beside the kept parent.
    expect(await liveFacts(vaultRoot)).toEqual([{ id: expect.any(String), version: "2026-11-29T21:00:00.000Z" }]);
  });
});
