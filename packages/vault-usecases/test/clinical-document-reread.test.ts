import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { hashClinicalFhirBaseUrl, hashClinicalFhirPatientId, type ClinicalDocumentExtractionOutput } from "@murphai/clinical-records";
import { deleteEvent, findEventByExternalRef, initializeVault, upsertEvent } from "@murphai/core";
import { listCanonicalEntities } from "@murphai/query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyClinicalEnrichmentProposals, terminalClinicalEnrichmentCovers, enqueueClinicalEnrichment, persistClinicalEnrichmentProposals, planClinicalExtractionUnits, readClinicalEnrichmentStatus, readNextClinicalEnrichment, saveClinicalExtraction } from "../src/clinical-enrichment.js";
import { checkRepeatedClinicalPage, importClinicalFhirSnapshot } from "../src/clinical-records.js";

// Counts canonical source-note lookups, which attesting a structured source makes.
const sourceLookups = vi.hoisted(() => ({ count: 0 }));
vi.mock("@murphai/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@murphai/core")>();
  return { ...core, findEventByExternalRef: (input: Parameters<typeof core.findEventByExternalRef>[0]) => {
    sourceLookups.count++;
    return core.findEventByExternalRef(input);
  } };
});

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

// `query` names the query that returned it, when that is not the resource's own.
type Download = { status: "downloaded"; body: string; mediaType: string; query?: string } | { status: "unavailable" };

const bundle = (resource: Record<string, unknown>) => JSON.stringify({ resourceType: "Bundle", type: "searchset", entry: [{ resource }] });

function snapshot(vaultRoot: string, retrievalJobId: string, fetchedAt: string, resourceType: "DocumentReference" | "Observation", content: string,
  queryScopeId = resourceType.toLowerCase()) {
  return {
    vaultRoot, connectionId: "synthetic-connection", retrievalJobId, retrievalProtocol: "query-slices-v2" as const,
    sourceSystem: "epic-fhir" as const, fetchedAt,
    fhirBaseUrlHash: hashClinicalFhirBaseUrl("https://ehr.example.test/fhir"), patientIdHash: hashClinicalFhirPatientId("synthetic-patient"),
    requestedScopes: [`patient/${resourceType}.read`], grantedScopes: [`patient/${resourceType}.read`],
    retrievalSlices: [{ queryScopeId, sliceId: "whole", resourceType, coverage: "whole-family" as const, queryFingerprint: "a".repeat(64) }],
    completedRetrievalSlices: [{ queryScopeId, sliceId: "whole" }],
    pages: [{ queryScopeId, sliceId: "whole", resourceType, content }],
  };
}

function documentInput(vaultRoot: string, retrievalJobId: string, fetchedAt: string, download: Download, resource: Record<string, unknown> = {}) {
  const content = bundle({
    ...resource, resourceType: "DocumentReference", id: "synthetic-document", status: "current", date: documentDate,
    subject: { reference: "Patient/synthetic-patient" },
    content: [{ attachment: { contentType: download.status === "downloaded" ? download.mediaType : "text/html", url: "Binary/synthetic-document" } }],
  });
  const bytes = download.status === "downloaded" ? Buffer.from(download.body) : null;
  const identity = { parentPageSha256: digest(content), resourceType: "DocumentReference", resourceId: "synthetic-document", attachmentIndex: 0 } as const;
  const relativePath = bytes ? `attachments/${digest(bytes)}.bin` : null;
  return {
    ...snapshot(vaultRoot, retrievalJobId, fetchedAt, "DocumentReference", content, download.status === "downloaded" ? download.query : undefined),
    documentAttachments: [bytes && relativePath && download.status === "downloaded"
      ? { ...identity, status: "downloaded" as const, relativePath, sha256: digest(bytes), byteLength: bytes.length, mediaType: download.mediaType }
      : { ...identity, status: "unavailable" as const, errorCode: "synthetic_unavailable" }],
    attachments: bytes && relativePath ? [{ relativePath, contentBase64: bytes.toString("base64") }] : [],
  };
}

async function importDocument(...args: Parameters<typeof documentInput>) {
  return importClinicalFhirSnapshot(documentInput(...args));
}

async function retrieve(vaultRoot: string, retrievalJobId: string, fetchedAt: string, download: Download, resource: Record<string, unknown> = {}) {
  const imported = await importDocument(vaultRoot, retrievalJobId, fetchedAt, download, resource);
  const bytes = download.status === "downloaded" ? Buffer.from(download.body) : null;
  const { jobId } = await enqueueClinicalEnrichment({ vaultRoot, manifestPath: imported.manifestPath, manifestSha256: imported.manifestSha256,
    keptAttachments: imported.keptDocumentAttachments });
  return { imported, jobId, sha256: bytes ? digest(bytes) : null };
}

// A structured source: its narrative value is what enrichment reads.
async function retrieveFinding(vaultRoot: string, retrievalJobId: string, fetchedAt: string, finding: string) {
  const imported = await importClinicalFhirSnapshot({ ...snapshot(vaultRoot, retrievalJobId, fetchedAt, "Observation", bundle({
    resourceType: "Observation", id: "synthetic-finding", status: "final", subject: { reference: "Patient/synthetic-patient" },
    effectiveDateTime: documentDate, code: { text: "Synthetic narrative" }, valueString: finding,
  })), documentAttachments: [], attachments: [] });
  const { jobId } = await enqueueClinicalEnrichment({ vaultRoot, manifestPath: imported.manifestPath, manifestSha256: imported.manifestSha256,
    structuredSources: imported.structuredEnrichmentSources });
  return { imported, jobId };
}

const outputsFor = (structured: boolean, value = 70, occurredAt = documentDate) => ({ labs: empty, history: empty, measurements: { status: "complete" as const, records: heartRate.records.map((record) => ({
  ...record, ...(structured ? { excerpt: `Heart rate ${value} bpm.` } : {}), dateEvidence: occurredAt,
  payload: { ...record.payload, occurredAt, measurements: [{ ...record.payload.measurements[0]!, value }] } })) } });

// The cursor's own extraction path: the job hands out the page, the worker saves its proposals.
async function extractAndApply(vaultRoot: string, { jobId }: { jobId: string }, value = 70, occurredAt = documentDate) {
  const work = await readNextClinicalEnrichment({ vaultRoot, jobId });
  if (work?.status !== "extract") throw new Error(`Expected an extraction, got ${work?.status}.`);
  await persistClinicalEnrichmentProposals({ vaultRoot, jobId, sourceSha256: work.source.sha256, page: 1, totalPages: 1,
    outputs: outputsFor(work.source.resource !== undefined, value, occurredAt) });
  return applyClinicalEnrichmentProposals({ vaultRoot, jobId });
}

// The hosted worker's path: the planner hands out the page and its proposals land in the cache.
async function extractThroughPlanner(vaultRoot: string, { jobId }: { jobId: string }, structured = false) {
  const units = (await planClinicalExtractionUnits({ vaultRoot, limit: 10, countPages: async () => 1 })).filter((unit) => unit.jobId === jobId);
  expect(units).toHaveLength(1);
  expect(await saveClinicalExtraction({ vaultRoot, unit: units[0]!, totalPages: 1, outputs: outputsFor(structured) })).toBe("saved");
  return units[0]!;
}

/** Runs a job's cursor to the end and returns each step it handed out. */
async function drive(vaultRoot: string, { jobId }: { jobId: string }) {
  const steps: string[] = [];
  for (let step = 0; step < 20; step++) {
    const work = await readNextClinicalEnrichment({ vaultRoot, jobId });
    steps.push(work?.status ?? "none");
    if (work?.status === "apply") await applyClinicalEnrichmentProposals({ vaultRoot, jobId });
    const status = await readClinicalEnrichmentStatus({ vaultRoot, jobId });
    if (status.status === "complete" || status.status === "blocked") return { steps, status };
    if (work?.status === "extract" || !work) throw new Error(`Job stopped at ${work?.status}.`);
  }
  throw new Error("Job did not finish.");
}
const liveFacts = async (vaultRoot: string) =>
  (await listCanonicalEntities(vaultRoot, { family: "event", kinds: ["measurement"], limit: 10 })).map((entity) => ({
    id: entity.entityId,
    version: (entity.attributes.externalRef as { version?: string } | undefined)?.version,
    value: (entity.attributes.measurements as { value?: number }[] | undefined)?.[0]?.value,
  }));
const countPlanned = async (vaultRoot: string, jobId: string) =>
  (await planClinicalExtractionUnits({ vaultRoot, limit: 10, countPages: async () => 1 })).filter((unit) => unit.jobId === jobId).length;

const html = (body: string): Download => ({ status: "downloaded", mediaType: "text/html", body: `<html><body><p>${body}</p></body></html>` });
// A generated clinical summary. Its generator stamps each copy with its own
// ids, version and generation time; the entry carries the clinical data.
const summary = (stamp: string, { body = "Heart rate 70 bpm.", value = "70", taken = "20200312", query = "document-references-summaries", authored = stamp } = {}): Download => ({
  status: "downloaded", mediaType: "application/xml", query,
  body: `<?xml version="1.0" encoding="UTF-8"?><ClinicalDocument xmlns="urn:hl7-org:v3"><id root="2.16.840.1.113883.3.${stamp}"/>`
    + `<effectiveTime value="${stamp}"/><versionNumber value="${stamp.slice(-4)}"/><author><time value="${authored}"/></author>`
    + `<legalAuthenticator><time value="${stamp}"/></legalAuthenticator><component><structuredBody><component><section>`
    + `<id root="1.2.840.${stamp}.1"/><text>${body}</text><entry><observation><id root="1.2.840.114350.7"/>`
    + `<effectiveTime value="${taken}"/><value value="${value}" unit="/min"/></observation></entry></section></component>`
    + `</structuredBody></component></ClinicalDocument>`,
});

// A clinical note as Epic renders it, naming its citation anchor afresh on each download.
const renderedNote = (copy: number): Download => ({
  status: "downloaded", mediaType: "text/html", query: "document-references-notes",
  body: `<html><body><p>Heart rate 70 bpm.</p><p><span id="epiccitedata${copy}f1c2d3e-0000-4000-8000-000000000001">Plan</span></p></body></html>`,
});

const first = "2026-11-25T06:13:00.000Z";
const later = "2026-11-29T21:00:00.000Z";

describe("later retrievals of unchanged clinical documents", () => {
  it("keeps a document with the same bytes and finishes its job without an apply", async () => {
    const vaultRoot = await vault();
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", first, html("Heart rate 70 bpm."));
    expect(initial.imported.canonical).toMatchObject({ createdCount: 1 });
    expect(await extractAndApply(vaultRoot, initial)).toMatchObject({ counts: { created: 1, held: 0 } });
    const facts = await liveFacts(vaultRoot);
    expect(facts).toEqual([{ id: expect.any(String), version: first, value: 70 }]);

    const reread = await retrieve(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    expect(reread.imported.canonical).toMatchObject({ applied: false, createdCount: 0, supersededCount: 0, retractedCount: 0 });
    expect(reread.imported.keptDocumentAttachments).toEqual([{ attachmentIndex: 0, revision: first }]);
    expect(await countPlanned(vaultRoot, reread.jobId)).toBe(0);
    const { steps, status } = await drive(vaultRoot, reread);
    expect(steps).not.toContain("apply");
    expect(status).toMatchObject({ status: "complete", counts: { created: 0, existing: 1, held: 0, documents: 1 } });
    expect(await liveFacts(vaultRoot)).toEqual(facts);
  });

  it("applies a kept document whose extraction only finishes after the later read", async () => {
    const vaultRoot = await vault();
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", first, html("Heart rate 70 bpm."));
    const reread = await retrieve(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    expect(reread.imported.keptDocumentAttachments).toEqual([{ attachmentIndex: 0, revision: first }]);
    await extractThroughPlanner(vaultRoot, reread);
    // The new cache entry is not proof the facts exist: the page still applies.
    const { steps, status } = await drive(vaultRoot, reread);
    expect(steps).toContain("apply");
    expect(status).toMatchObject({ counts: { created: 1, held: 0 } });
    // The facts bind to the revision the parent kept, as the earlier read's would.
    expect(await liveFacts(vaultRoot)).toEqual([{ id: expect.any(String), version: first, value: 70 }]);
    expect((await drive(vaultRoot, initial)).status).toMatchObject({ counts: { created: 0, existing: 1 } });
  });

  it.each([
    { name: "changed text", before: html("Heart rate 70 bpm."), after: html("Heart rate 64 bpm."), rebuilt: 64 },
    { name: "a regenerated summary with changed text", before: summary("20261125061300"), after: summary("20261129210000", { body: "Heart rate 64 bpm." }), rebuilt: 64 },
    { name: "a regenerated summary with a changed entry value", before: summary("20261125061300"), after: summary("20261129210000", { value: "64" }), rebuilt: 64 },
    { name: "a regenerated summary with a changed entry date", before: summary("20261125061300"), after: summary("20261129210000", { taken: "20200313" }), rebuilt: 70, day: "2020-03-13" },
    // A stored note changes its bytes only when edited, so its stamps are compared too.
    { name: "a stamped note from another query", before: summary("20261125061300", { query: "documentreference" }), after: summary("20261129210000", { query: "documentreference" }), rebuilt: 70 },
  ])("rebuilds the document's facts from the new bytes for $name", async ({ before, after, rebuilt, day = documentDate.slice(0, 10) }) => {
    const vaultRoot = await vault();
    await extractAndApply(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, before));
    const changed = await retrieve(vaultRoot, "synthetic-retrieval-2", later, after);
    expect(changed.imported.canonical).toMatchObject({ supersededCount: 1, retractedCount: 1 });
    expect(changed.imported.keptDocumentAttachments).toEqual([]);
    expect(await liveFacts(vaultRoot)).toEqual([]);
    expect(await extractAndApply(vaultRoot, changed, rebuilt, `${day}T12:00:00.000Z`)).toMatchObject({ counts: { created: 1 } });
    expect(await liveFacts(vaultRoot)).toEqual([{ id: expect.any(String), version: later, value: rebuilt }]);
    const [rebuiltFact] = await listCanonicalEntities(vaultRoot, { family: "event", kinds: ["measurement"], limit: 10 });
    expect(rebuiltFact?.attributes.occurredAt).toMatch(new RegExp(`^${day}`, "u"));
  });

  it.each([
    { name: "a summary", copy: (index: number) => summary(["20261125061300", "20261129210000", "20261201210000"][index]!) },
    // Its generator crossed a second while writing the later copies.
    { name: "a summary signed a second after it was generated", copy: (index: number) => summary(
      ["20261125061300", "20261129205959", "20261201210000"][index]!, { authored: ["20261125061300", "20261129210000", "20261201210001"][index]! }) },
    { name: "a note", copy: renderedNote },
  ])("keeps $name whose copy differs only in what its renderer restamps, and reads nothing again", async ({ copy }) => {
    const vaultRoot = await vault();
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", first, copy(0));
    await extractAndApply(vaultRoot, initial);
    const facts = await liveFacts(vaultRoot);
    expect(facts).toEqual([{ id: expect.any(String), version: first, value: 70 }]);
    for (const [index, fetchedAt] of [later, "2026-12-01T21:00:00.000Z"].entries()) {
      const reread = await retrieve(vaultRoot, `synthetic-retrieval-${index + 2}`, fetchedAt, copy(index + 1));
      expect(reread.sha256).not.toBe(initial.sha256);
      expect(reread.imported.canonical).toMatchObject({ createdCount: 0, supersededCount: 0, retractedCount: 0 });
      // Each later copy is compared with the download the kept record came from.
      expect(reread.imported.keptDocumentAttachments).toEqual([{ attachmentIndex: 0, revision: first, sha256: initial.sha256 }]);
      expect(await countPlanned(vaultRoot, reread.jobId)).toBe(0);
      const { steps, status } = await drive(vaultRoot, reread);
      expect(steps).not.toContain("apply");
      expect(status).toMatchObject({ status: "complete", counts: { created: 0, existing: 1, held: 0 } });
      expect(await liveFacts(vaultRoot)).toEqual(facts);
    }
  });

  it("leaves a fact the member deleted deleted under a restamped summary copy", async () => {
    const vaultRoot = await vault();
    await extractAndApply(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, summary("20261125061300")));
    await deleteEvent({ vaultRoot, eventId: (await liveFacts(vaultRoot))[0]!.id });
    // Found only by its identity, which the first copy's hash names.
    const reread = await retrieve(vaultRoot, "synthetic-retrieval-2", later, summary("20261129210000"));
    const { steps, status } = await drive(vaultRoot, reread);
    expect(steps).not.toContain("apply");
    expect(status).toMatchObject({ status: "complete", counts: { created: 0, existing: 1, held: 0 } });
    expect(await liveFacts(vaultRoot)).toEqual([]);
  });

  it("extracts a kept summary whose first extraction never finished once, keyed by its first copy", async () => {
    const vaultRoot = await vault();
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", first, summary("20261125061300"));
    const reread = await retrieve(vaultRoot, "synthetic-retrieval-2", later, summary("20261129210000"));
    expect(reread.imported.keptDocumentAttachments).toEqual([{ attachmentIndex: 0, revision: first, sha256: initial.sha256 }]);
    // The extraction reads the current file, and is keyed by the first copy.
    const unit = await extractThroughPlanner(vaultRoot, reread);
    expect(unit).toMatchObject({ cacheSha256: initial.sha256, source: { sha256: reread.sha256 } });
    expect(unit.documentPath).toContain("synthetic-retrieval-2");
    expect((await drive(vaultRoot, reread)).steps).toContain("apply");
    const facts = await liveFacts(vaultRoot);
    expect(facts).toEqual([{ id: expect.any(String), version: first, value: 70 }]);
    // The first job and a later copy both find that extraction and those facts.
    for (const job of [initial, await retrieve(vaultRoot, "synthetic-retrieval-3", "2026-12-01T21:00:00.000Z", summary("20261201210000"))]) {
      expect(await countPlanned(vaultRoot, job.jobId)).toBe(0);
      expect((await drive(vaultRoot, job)).steps).not.toContain("apply");
    }
    expect(await liveFacts(vaultRoot)).toEqual(facts);
  });

  it("does not keep a withdrawn document", async () => {
    const vaultRoot = await vault();
    // An unsupported modifier withdraws the source; facts must not bind to the old tombstone.
    const withdrawn = { modifierExtension: [{ url: "https://ehr.example.test/unsupported-modifier", valueBoolean: true }] };
    await extractAndApply(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, html("Heart rate 70 bpm.")));
    expect((await retrieve(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."), withdrawn)).imported.canonical).toMatchObject({ retractedCount: 2 });
    expect(await liveFacts(vaultRoot)).toEqual([]);
    const again = await retrieve(vaultRoot, "synthetic-retrieval-3", "2026-12-01T21:00:00.000Z", html("Heart rate 70 bpm."), withdrawn);
    expect(again.imported.keptDocumentAttachments).toEqual([]);
    expect((await drive(vaultRoot, again)).status).toMatchObject({ status: "blocked", counts: { created: 0, held: 1 } });
    expect(await liveFacts(vaultRoot)).toEqual([]);
  });

  it("derives a document whose earlier download failed once it downloads", async () => {
    const vaultRoot = await vault();
    await retrieve(vaultRoot, "synthetic-retrieval-1", first, { status: "unavailable" });
    const downloaded = await retrieve(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    expect(downloaded.imported.canonical).toMatchObject({ supersededCount: 1 });
    expect(await extractAndApply(vaultRoot, downloaded)).toMatchObject({ counts: { created: 1 } });
  });
});

describe("later retrievals of unchanged structured sources", () => {
  it("finishes a kept source without an apply while its facts are live", async () => {
    const vaultRoot = await vault();
    const initial = await retrieveFinding(vaultRoot, "synthetic-retrieval-1", first, "Heart rate 70 bpm.");
    expect(await extractAndApply(vaultRoot, initial)).toMatchObject({ counts: { created: 1, held: 0 } });
    const facts = await liveFacts(vaultRoot);
    expect(facts).toEqual([{ id: expect.any(String), version: first, value: 70 }]);

    const reread = await retrieveFinding(vaultRoot, "synthetic-retrieval-2", later, "Heart rate 70 bpm.");
    expect(reread.imported.canonical).toMatchObject({ createdCount: 0, supersededCount: 0, retractedCount: 0 });
    const { steps, status } = await drive(vaultRoot, reread);
    expect(steps).not.toContain("apply");
    expect(status).toMatchObject({ status: "complete", counts: { created: 0, existing: 1, held: 0 } });
    expect(await liveFacts(vaultRoot)).toEqual(facts);
  });

  it("leaves a fact the member deleted deleted and finishes the reread", async () => {
    const vaultRoot = await vault();
    await extractAndApply(vaultRoot, await retrieveFinding(vaultRoot, "synthetic-retrieval-1", first, "Heart rate 70 bpm."));
    await deleteEvent({ vaultRoot, eventId: (await liveFacts(vaultRoot))[0]!.id });
    const reread = await retrieveFinding(vaultRoot, "synthetic-retrieval-2", later, "Heart rate 70 bpm.");
    const { steps, status } = await drive(vaultRoot, reread);
    expect(steps).not.toContain("apply");
    expect(status).toMatchObject({ status: "complete", counts: { created: 0, existing: 1, held: 0 } });
    expect(await liveFacts(vaultRoot)).toEqual([]);
  });

  it("finishes a kept source whose cached fact is held without an apply, keeping the hold", async () => {
    const vaultRoot = await vault();
    // The proposal quotes a value the source does not contain, so it is held.
    expect(await extractAndApply(vaultRoot, await retrieveFinding(vaultRoot, "synthetic-retrieval-1", first, "Heart rate 70 bpm."), 64))
      .toMatchObject({ counts: { created: 0, held: 1 } });
    const reread = await retrieveFinding(vaultRoot, "synthetic-retrieval-2", later, "Heart rate 70 bpm.");
    const { steps, status } = await drive(vaultRoot, reread);
    expect(steps).not.toContain("apply");
    expect(status).toMatchObject({ status: "blocked", counts: { created: 0, held: 1 } });
    expect(status.holdReasons).toHaveLength(1);
    expect(await liveFacts(vaultRoot)).toEqual([]);
  });

  it("reads a changed source again", async () => {
    const vaultRoot = await vault();
    await extractAndApply(vaultRoot, await retrieveFinding(vaultRoot, "synthetic-retrieval-1", first, "Heart rate 70 bpm."));
    const changed = await retrieveFinding(vaultRoot, "synthetic-retrieval-2", later, "Heart rate 64 bpm.");
    expect(changed.imported.canonical).toMatchObject({ supersededCount: 1 });
    expect(await extractAndApply(vaultRoot, changed, 64)).toMatchObject({ counts: { created: 1 } });
    expect(await liveFacts(vaultRoot)).toEqual([{ id: expect.any(String), version: later, value: 64 }]);
  });

  it("plans past a cached source without looking up its source note", async () => {
    const vaultRoot = await vault();
    await extractAndApply(vaultRoot, await retrieveFinding(vaultRoot, "synthetic-retrieval-1", first, "Heart rate 70 bpm."));
    const reread = await retrieveFinding(vaultRoot, "synthetic-retrieval-2", later, "Heart rate 70 bpm.");
    sourceLookups.count = 0;
    expect(await countPlanned(vaultRoot, reread.jobId)).toBe(0);
    expect(sourceLookups.count).toBe(0);
    // A changed source has no cached reading, so it is attested and planned.
    const changed = await retrieveFinding(vaultRoot, "synthetic-retrieval-3", "2026-11-30T21:00:00.000Z", "Heart rate 64 bpm.");
    expect(await countPlanned(vaultRoot, changed.jobId)).toBe(1);
    expect(sourceLookups.count).toBeGreaterThan(0);
  });

  it("applies a kept source whose extraction only finishes after the later read", async () => {
    const vaultRoot = await vault();
    await retrieveFinding(vaultRoot, "synthetic-retrieval-1", first, "Heart rate 70 bpm.");
    const reread = await retrieveFinding(vaultRoot, "synthetic-retrieval-2", later, "Heart rate 70 bpm.");
    expect(reread.imported.canonical).toMatchObject({ supersededCount: 0 });
    await extractThroughPlanner(vaultRoot, reread, true);
    const { steps, status } = await drive(vaultRoot, reread);
    expect(steps).toContain("apply");
    expect(status).toMatchObject({ counts: { created: 1, held: 0 } });
    expect(await liveFacts(vaultRoot)).toEqual([{ id: expect.any(String), version: first, value: 70 }]);
  });
});

const parentNote = async (vaultRoot: string) => (await listCanonicalEntities(vaultRoot, { family: "event", kinds: ["note"], limit: 10 }))
  .find((entity) => entity.attributes.noteType === "fhir_document_reference")!;

describe("a replayed later import", () => {
  it("binds a kept document to the kept revision", async () => {
    const vaultRoot = await vault();
    await extractAndApply(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, html("Heart rate 70 bpm.")));
    // The later import commits, then the process stops before it enqueues enrichment.
    expect((await importDocument(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."))).keptDocumentAttachments)
      .toEqual([{ attachmentIndex: 0, revision: first }]);
    const replayed = await retrieve(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    expect(replayed.imported.keptDocumentAttachments).toEqual([{ attachmentIndex: 0, revision: first }]);
    expect((await drive(vaultRoot, replayed)).steps).not.toContain("apply");
    expect(await liveFacts(vaultRoot)).toEqual([{ id: expect.any(String), version: first, value: 70 }]);
  });

  it("keys a replayed summary by its first copy", async () => {
    const vaultRoot = await vault();
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", first, summary("20261125061300"));
    await extractAndApply(vaultRoot, initial);
    await importDocument(vaultRoot, "synthetic-retrieval-2", later, summary("20261129210000"));
    const replayed = await retrieve(vaultRoot, "synthetic-retrieval-2", later, summary("20261129210000"));
    expect(replayed.imported.keptDocumentAttachments).toEqual([{ attachmentIndex: 0, revision: first, sha256: initial.sha256 }]);
    expect(await countPlanned(vaultRoot, replayed.jobId)).toBe(0);
    expect((await drive(vaultRoot, replayed)).steps).not.toContain("apply");
  });

  it("keeps nothing on replay once a correction is the record's revision", async () => {
    const vaultRoot = await vault();
    await extractAndApply(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, html("Heart rate 70 bpm.")));
    await importDocument(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    // A correction read between the two lands before the later read's job is enqueued.
    await importDocument(vaultRoot, "synthetic-retrieval-3", "2026-11-27T09:00:00.000Z", html("Heart rate 64 bpm."));
    expect(await parentNote(vaultRoot)).toMatchObject({ attributes: { externalRef: { version: "2026-11-27T09:00:00.000Z" } } });
    const replayed = await retrieve(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    expect(replayed.imported.keptDocumentAttachments).toEqual([]);
  });

  it("keeps nothing on replay when the kept record's download can no longer be read", async () => {
    const vaultRoot = await vault();
    await extractAndApply(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, html("Heart rate 70 bpm.")));
    await importDocument(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    const manifests = (await readdir(path.join(vaultRoot, "raw"), { recursive: true }))
      .filter((file) => file.includes("synthetic-retrieval-1") && file.endsWith("manifest.json"));
    expect(manifests).toHaveLength(1);
    await rm(path.join(vaultRoot, "raw", manifests[0]!));
    // No proof, so the document re-derives as a changed one would.
    const replayed = await retrieve(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    expect(replayed.imported.keptDocumentAttachments).toEqual([]);
  });

  it("withholds facts from a kept document the member deleted before the replay", async () => {
    const vaultRoot = await vault();
    // The first read was never extracted, so nothing exists to keep yet.
    await retrieve(vaultRoot, "synthetic-retrieval-1", first, html("Heart rate 70 bpm."));
    await importDocument(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    await deleteEvent({ vaultRoot, eventId: (await parentNote(vaultRoot)).entityId });
    const replayed = await retrieve(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    expect(replayed.imported.keptDocumentAttachments).toEqual([{ attachmentIndex: 0, revision: first }]);
    const work = await readNextClinicalEnrichment({ vaultRoot, jobId: replayed.jobId });
    expect(work?.status).toBe("extract");
    await persistClinicalEnrichmentProposals({ vaultRoot, jobId: replayed.jobId, sourceSha256: replayed.sha256!, page: 1, totalPages: 1, outputs: outputsFor(false) });
    await applyClinicalEnrichmentProposals({ vaultRoot, jobId: replayed.jobId }).catch(() => null);
    expect(await liveFacts(vaultRoot)).toEqual([]);
  });
});

describe("member changes to a kept document's facts", () => {
  it("leaves a fact the member deleted deleted and finishes the reread", async () => {
    const vaultRoot = await vault();
    await extractAndApply(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, html("Heart rate 70 bpm.")));
    await deleteEvent({ vaultRoot, eventId: (await liveFacts(vaultRoot))[0]!.id });
    const reread = await retrieve(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    expect(reread.imported.keptDocumentAttachments).toEqual([{ attachmentIndex: 0, revision: first }]);
    const { steps, status } = await drive(vaultRoot, reread);
    expect(steps).not.toContain("apply");
    expect(status).toMatchObject({ status: "complete", counts: { created: 0, existing: 1, held: 0 } });
    expect(await liveFacts(vaultRoot)).toEqual([]);
  });

  it("keeps a fact the member moved to another day and finishes the reread", async () => {
    const vaultRoot = await vault();
    await extractAndApply(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, html("Heart rate 70 bpm.")));
    const [fact] = await liveFacts(vaultRoot);
    const stored = (await listCanonicalEntities(vaultRoot, { family: "event", kinds: ["measurement"], limit: 10 }))[0]!;
    const ref = stored.attributes.externalRef as { system: string; resourceType: string; resourceId: string; facet: string; version: string };
    const record = await findEventByExternalRef({ vaultRoot, ...ref });
    const moved = "2020-03-14T09:00:00.000Z";
    await upsertEvent({ vaultRoot, payload: { ...record!, occurredAt: moved, dayKey: "2020-03-14" } });
    const reread = await retrieve(vaultRoot, "synthetic-retrieval-2", later, html("Heart rate 70 bpm."));
    const { steps, status } = await drive(vaultRoot, reread);
    expect(steps).not.toContain("apply");
    expect(status).toMatchObject({ status: "complete", counts: { created: 0, existing: 1, held: 0 } });
    expect(await liveFacts(vaultRoot)).toEqual([fact]);
    expect((await findEventByExternalRef({ vaultRoot, ...ref }))?.occurredAt).toBe(moved);
  });
});

// A summary long enough to read in three text windows, with one reading only in each.
const filler = (length: number) => "Synthetic chart filler. ".repeat(Math.ceil(length / 24)).slice(0, length);
const longSummary = (stamp: string, { last = 63, value = "70", media = false, tail = 5_000 } = {}) => summary(stamp, { value,
  body: `${media ? '<img src="synthetic.png"/>' : ""}Heart rate 61 bpm. ${filler(14_000)} Heart rate 62 bpm. ${filler(10_000)} Heart rate ${last} bpm. ${filler(tail)}` });
// Each window's reading falls on its own day, so the three never conflict.
const pageDay = (page: number) => `2020-03-1${page}T12:00:00.000Z`;
const plannedPages = async (vaultRoot: string, jobId: string) =>
  (await planClinicalExtractionUnits({ vaultRoot, limit: 10, countPages: async () => 3 })).filter((unit) => unit.jobId === jobId);

/** Runs a job's cursor to the end, extracting each page it hands out with one reading per window. */
async function driveReading(vaultRoot: string, { jobId }: { jobId: string }, values: number[]) {
  const read: number[] = [];
  for (let step = 0; step < 20; step++) {
    const work = await readNextClinicalEnrichment({ vaultRoot, jobId });
    if (work?.status === "extract") {
      read.push(work.page);
      await persistClinicalEnrichmentProposals({ vaultRoot, jobId, sourceSha256: work.source.sha256, page: work.page, totalPages: values.length,
        outputs: outputsFor(false, values[work.page - 1], pageDay(work.page)) });
    }
    if (work?.status === "extract" || work?.status === "apply") await applyClinicalEnrichmentProposals({ vaultRoot, jobId });
    const status = await readClinicalEnrichmentStatus({ vaultRoot, jobId });
    if (status.status === "complete" || status.status === "blocked") return { read, status };
    if (!work || work.status === "deferred") throw new Error(`Job stopped at ${work?.status}.`);
  }
  throw new Error("Job did not finish.");
}
const factValues = async (vaultRoot: string) => (await liveFacts(vaultRoot)).map(({ version, value }) => [version, value]).sort();
const extractionCache = (vaultRoot: string) => path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment/extraction-v4");
const bytesKey = (sha256: string) => digest(JSON.stringify([sha256, "application/xml", documentDate]));
/** Leaves only the windows saved under these downloads' bytes, as saves did before windows had a shared key. */
async function dropSharedWindowKeys(vaultRoot: string, ...downloads: string[]) {
  const kept = new Set(downloads.map(bytesKey));
  for (const entry of await readdir(extractionCache(vaultRoot))) {
    if (!kept.has(entry)) await rm(path.join(extractionCache(vaultRoot), entry), { recursive: true });
  }
}

describe("a long text document read in windows", () => {
  const latest = "2026-11-30T08:00:00.000Z";

  it("requires cached proposals for every page before reusing a completed document", async () => {
    const vaultRoot = await vault();
    const initial = await retrieve(vaultRoot, "cache-coverage", first, longSummary("20261125061300"));
    const completed = await driveReading(vaultRoot, initial, [61, 62, 63]);
    expect(completed.status.status).toBe("complete");
    const covers = () => terminalClinicalEnrichmentCovers(vaultRoot, initial.imported.manifestPath, initial.jobId, []);
    expect(await covers()).toBe(true);
    await dropSharedWindowKeys(vaultRoot, initial.sha256!);
    await rm(path.join(extractionCache(vaultRoot), bytesKey(initial.sha256!), "3.json"));
    expect(await covers()).toBe(false);
    expect(await readClinicalEnrichmentStatus({ vaultRoot, jobId: initial.jobId })).toEqual(completed.status);
  });

  it("reads none of a changed copy again when the windows' text is unchanged", async () => {
    const vaultRoot = await vault();
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", first, longSummary("20261125061300"));
    expect((await driveReading(vaultRoot, initial, [61, 62, 63])).read).toEqual([1, 2, 3]);
    // Only an entry value the windows never show changed, so the copy is not kept.
    const changed = await retrieve(vaultRoot, "synthetic-retrieval-2", later, longSummary("20261129210000", { value: "64" }));
    expect(changed.imported.canonical).toMatchObject({ supersededCount: 1 });
    expect(await liveFacts(vaultRoot)).toEqual([]);
    expect(await plannedPages(vaultRoot, changed.jobId)).toEqual([]);
    const { read, status } = await driveReading(vaultRoot, changed, [61, 62, 63]);
    expect(read).toEqual([]);
    expect(status).toMatchObject({ status: "complete", counts: { created: 3, held: 0 } });
    expect(await factValues(vaultRoot)).toEqual([[later, 61], [later, 62], [later, 63]]);
    // The copy keeps the windows it found under its own bytes too, which a rolled-back build reads.
    expect((await readdir(path.join(extractionCache(vaultRoot), bytesKey(changed.sha256!)))).sort()).toEqual(["1.json", "2.json", "3.json"]);
  });

  it("reads again only the window whose text changed", async () => {
    const vaultRoot = await vault();
    await driveReading(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, longSummary("20261125061300")), [61, 62, 63]);
    const changed = await retrieve(vaultRoot, "synthetic-retrieval-2", later, longSummary("20261129210000", { last: 68 }));
    expect(changed.imported.canonical).toMatchObject({ supersededCount: 1 });
    expect((await plannedPages(vaultRoot, changed.jobId)).map((unit) => unit.page)).toEqual([3]);
    expect((await driveReading(vaultRoot, changed, [61, 62, 68])).read).toEqual([3]);
    expect(await factValues(vaultRoot)).toEqual([[later, 61], [later, 62], [later, 68]]);
  });

  it("finds a window saved only under its download's bytes", async () => {
    const vaultRoot = await vault();
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", first, longSummary("20261125061300"));
    const units = await plannedPages(vaultRoot, initial.jobId);
    expect(units.map((unit) => [unit.page, unit.cacheSha256])).toEqual([1, 2, 3].map((page) => [page, initial.sha256]));
    for (const unit of units) {
      expect(await saveClinicalExtraction({ vaultRoot, unit, totalPages: 3, outputs: outputsFor(false, 60 + unit.page, pageDay(unit.page)) })).toBe("saved");
    }
    // Saves from before this change, or read by a build rolled back to one, have only this key.
    await dropSharedWindowKeys(vaultRoot, initial.sha256!);
    expect(await readdir(extractionCache(vaultRoot))).toHaveLength(1);
    expect(await plannedPages(vaultRoot, initial.jobId)).toEqual([]);
    const { read, status } = await driveReading(vaultRoot, initial, [61, 62, 63]);
    expect(read).toEqual([]);
    expect(status).toMatchObject({ status: "complete", counts: { created: 3 } });
  });

  it("keeps a copy's own reading over another copy's reading of the same text", async () => {
    const vaultRoot = await vault();
    const original = longSummary("20261125061300");
    const initial = await retrieve(vaultRoot, "synthetic-retrieval-1", first, original);
    await driveReading(vaultRoot, initial, [61, 62, 63]);
    await dropSharedWindowKeys(vaultRoot, initial.sha256!);
    // Another copy with the same windows is read afresh, and read differently.
    const changed = await retrieve(vaultRoot, "synthetic-retrieval-2", later, longSummary("20261129210000", { value: "64" }));
    expect((await driveReading(vaultRoot, changed, [71, 72, 73])).read).toEqual([1, 2, 3]);
    const restored = await retrieve(vaultRoot, "synthetic-retrieval-3", latest, original);
    expect(restored.sha256).toBe(initial.sha256);
    expect((await driveReading(vaultRoot, restored, [0, 0, 0])).read).toEqual([]);
    expect(await factValues(vaultRoot)).toEqual([[latest, 61], [latest, 62], [latest, 63]]);
  });

  it("reads the last window again when a copy adds media its text does not show", async () => {
    const vaultRoot = await vault();
    await driveReading(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, longSummary("20261125061300")), [61, 62, 63]);
    const pictured = await retrieve(vaultRoot, "synthetic-retrieval-2", later, longSummary("20261129210000", { value: "64", media: true }));
    expect(pictured.imported.canonical).toMatchObject({ supersededCount: 1 });
    expect((await plannedPages(vaultRoot, pictured.jobId)).map((unit) => unit.page)).toEqual([3]);
  });

  it("shares no window of a text too long to read", async () => {
    const vaultRoot = await vault();
    await driveReading(vaultRoot, await retrieve(vaultRoot, "synthetic-retrieval-1", first, longSummary("20261125061300")), [61, 62, 63]);
    const long = await retrieve(vaultRoot, "synthetic-retrieval-2", later, longSummary("20261129210000", { value: "64", tail: 600_000 }));
    expect((await plannedPages(vaultRoot, long.jobId)).map((unit) => unit.page)).toContain(1);
  });
});

describe("a daily retrieval that repeats a generated summary", () => {
  // A daily sync's page: one batch of a run, remembered for the next day's check.
  const daily = (vaultRoot: string, day: number, fetchedAt: string, download: Download) => ({
    ...documentInput(vaultRoot, `synthetic-run-${day}-batch-0`, fetchedAt, download),
    batch: { runId: `synthetic-run-${day}`, index: 0 }, generation: day, evidenceRepresentation: "original-json-v1" as const, completedRetrievalSlices: [],
    assertCurrent: async () => {},
  });

  // Only a summary takes the stamp rule: a note's XML changes its ids and dates together when corrected.
  it.each([["document-references-summaries", true], ["document-references-notes", false], ["documentreference", false]] as const)(
    "keeps the earlier copy of a %s download only when its renderer's stamps changed", async (query, kept) => {
      const vaultRoot = await vault();
      const imported = await importClinicalFhirSnapshot(daily(vaultRoot, 1, first, summary("20261125061300", { query })), 0);
      const { jobId } = await enqueueClinicalEnrichment({ vaultRoot, manifestPath: imported.manifestPath, manifestSha256: imported.manifestSha256 });
      await extractAndApply(vaultRoot, { jobId });
      expect((await drive(vaultRoot, { jobId })).status).toMatchObject({ status: "complete" });

      const same = await checkRepeatedClinicalPage(daily(vaultRoot, 2, later, summary("20261125061300", { query })), 0);
      expect(same?.counts).toMatchObject({ rawFileCount: 0, createdCount: 0, supersededCount: 0, retractedCount: 0 });
      const restamped = await checkRepeatedClinicalPage(daily(vaultRoot, 2, later, summary("20261129210000", { query })), 0);
      expect(restamped === null ? null : restamped.counts.rawFileCount).toBe(kept ? 0 : null);
      // A changed summary is published again.
      expect(await checkRepeatedClinicalPage(daily(vaultRoot, 2, later, summary("20261129210000", { query, body: "Heart rate 64 bpm." })), 0)).toBeNull();
    });

  it("proves an unchanged restamped copy from a bound retired.json contentDigest, and fails closed when damaged", async () => {
    const { classifyClinicalRawRetirement, recheckClinicalRawRetirementUnderLocks, retireClinicalRawBatches } = await import("../src/clinical-duplicate-cleanup.js");
    const vaultRoot = await vault();
    const firstImport = await importClinicalFhirSnapshot(daily(vaultRoot, 1, first, summary("20261125061300")), 0);
    const { jobId } = await enqueueClinicalEnrichment({ vaultRoot, manifestPath: firstImport.manifestPath, manifestSha256: firstImport.manifestSha256 });
    await extractAndApply(vaultRoot, { jobId });
    expect((await drive(vaultRoot, { jobId })).status).toMatchObject({ status: "complete" });
    // Second retrieval keeps a newer copy in repeat-evidence so day 1's copy can retire with its contentDigest.
    const secondImport = await importClinicalFhirSnapshot(daily(vaultRoot, 2, later, summary("20261129210000")), 0);
    expect(secondImport.canonical.supersededCount).toBe(0);
    const { jobId: job2 } = await enqueueClinicalEnrichment({
      vaultRoot, manifestPath: secondImport.manifestPath, manifestSha256: secondImport.manifestSha256, keptAttachments: secondImport.keptDocumentAttachments,
    });
    expect((await drive(vaultRoot, { jobId: job2 })).status).toMatchObject({ status: "complete" });
    // Compact completed jobs out of pending.json, as the hosted enrichment loop does before idle checkpoint.
    expect(await readNextClinicalEnrichment({ vaultRoot })).toBeNull();

    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const rechecked = await recheckClinicalRawRetirementUnderLocks({ vaultRoot, classification });
    await retireClinicalRawBatches({ vaultRoot, batches: rechecked, retiredAt: "2026-12-01T00:00:00.000Z" });
    const firstDir = path.posix.dirname(firstImport.manifestPath);
    const firstDownload = summary("20261125061300");
    if (firstDownload.status !== "downloaded") throw new Error("Expected downloaded summary.");
    const firstSha = digest(firstDownload.body);
    const firstAttPath = path.join(vaultRoot, firstDir, `attachments/${firstSha}.bin`);
    await expect(stat(firstAttPath)).rejects.toThrow();

    // Repeat check and forced fresh import both prove day 3 unchanged from day 1's retired.json digest.
    const day3 = daily(vaultRoot, 3, "2026-12-02T01:00:00.000Z", summary("20261202010000"));
    const repeat = await checkRepeatedClinicalPage(day3, 0);
    expect(repeat?.counts).toMatchObject({ rawFileCount: 0, supersededCount: 0, retractedCount: 0 });
    const forced = await importClinicalFhirSnapshot({ ...day3, batch: { runId: "synthetic-run-3-forced", index: 0 }, retrievalJobId: "synthetic-run-3-forced-batch-0" });
    expect(forced.canonical.supersededCount).toBe(0);
    expect(forced.keptDocumentAttachments).toEqual([{ attachmentIndex: 0, revision: first, sha256: firstSha }]);
    // Replay of the same import also reconstructs keptDocumentAttachments from retired.json.
    const replayed = await importClinicalFhirSnapshot({ ...day3, batch: { runId: "synthetic-run-3-forced", index: 0 }, retrievalJobId: "synthetic-run-3-forced-batch-0" });
    expect(replayed.keptDocumentAttachments).toEqual(forced.keptDocumentAttachments);

    // Real content change still supersedes.
    const changed = await importClinicalFhirSnapshot(daily(vaultRoot, 4, "2026-12-03T01:00:00.000Z", summary("20261203010000", { body: "Heart rate 88 bpm." })));
    expect(changed.canonical.supersededCount).toBe(1);
  });

  it("fails closed when a retired.json digest is missing, unbound, or contradicted by corrupt bytes on disk", async () => {
    const { classifyClinicalRawRetirement, recheckClinicalRawRetirementUnderLocks, retireClinicalRawBatches } = await import("../src/clinical-duplicate-cleanup.js");
    for (const fault of ["unbound-manifest", "missing-digest", "corrupt-on-disk"] as const) {
      const vaultRoot = await vault();
      const firstImport = await importClinicalFhirSnapshot(daily(vaultRoot, 1, first, summary("20261125061300")), 0);
      await importClinicalFhirSnapshot(daily(vaultRoot, 2, later, summary("20261129210000")), 0);
      const classification = await classifyClinicalRawRetirement({ vaultRoot });
      const rechecked = await recheckClinicalRawRetirementUnderLocks({ vaultRoot, classification });
      await retireClinicalRawBatches({ vaultRoot, batches: rechecked, retiredAt: "2026-12-01T00:00:00.000Z" });
      const firstDir = path.posix.dirname(firstImport.manifestPath);
      const retiredPath = path.join(vaultRoot, firstDir, "retired.json");
      const record = JSON.parse(await readFile(retiredPath, "utf8"));
      if (fault === "unbound-manifest") {
        await writeFile(retiredPath, JSON.stringify({ ...record, manifestSha256: "0".repeat(64) }));
      } else if (fault === "missing-digest") {
        const { contentDigests: _drop, ...withoutDigests } = record;
        await writeFile(retiredPath, JSON.stringify(withoutDigests));
      } else {
        // Corrupt bytes present on disk must fail integrity instead of falling back to retired.json.
        await writeFile(path.join(vaultRoot, firstDir, record.files[0]), "corrupted bytes");
      }
      const next = await importClinicalFhirSnapshot(daily(vaultRoot, 3, "2026-12-02T01:00:00.000Z", summary("20261202010000")));
      expect(next.canonical.supersededCount, fault).toBe(1);
    }
  });

  it("does not write a repeat-evidence locator for a bounded-window slice", async () => {
    const vaultRoot = await vault();
    const base = daily(vaultRoot, 1, first, summary("20261125061300"));
    const bounded = {
      ...base,
      retrievalSlices: [{
        ...base.retrievalSlices[0]!,
        coverage: "bounded-window" as const,
        sliceId: "daily-2026-11-25",
        from: "2026-11-18T00:00:00.000Z",
        to: "2026-11-26T00:00:00.000Z",
      }],
      pages: [{ ...base.pages[0]!, sliceId: "daily-2026-11-25" }],
    };
    await importClinicalFhirSnapshot(bounded, 0);
    const repeatDir = path.join(vaultRoot, ".runtime/operations/clinical-records/repeat-evidence");
    await expect(stat(repeatDir)).rejects.toThrow();
  });

  it("keeps retrieval-dated Epic Smoking History observations unchanged across daily effectivePeriod.end bumps and supersedes on real stop dates or value changes", async () => {
    const vaultRoot = await vault();
    const slice = {
      queryScopeId: "observation-social-history",
      sliceId: "whole",
      resourceType: "Observation" as const,
      coverage: "whole-family" as const,
      queryFingerprint: digest("epic-fhir-r4:Observation:social-history:v1"),
    };
    const smokingObs = (end: string, valueText = "Never") => ({
      resourceType: "Observation",
      id: "obs-smoking-daily-1",
      status: "final",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "social-history", display: "Social History" }] }],
      code: { coding: [{ system: "http://loinc.org", code: "72166-2", display: "Tobacco smoking status" }], text: "Smoking History" },
      subject: { reference: "Patient/synthetic-reread-patient" },
      effectivePeriod: { start: "2024-10-25", end },
      issued: "2024-10-25T04:00:00Z",
      valueCodeableConcept: { text: valueText },
    });
    const makeSocialSnapshot = (generation: number, fetchedAt: string, resources: Record<string, unknown>[]) => ({
      vaultRoot,
      connectionId: "conn_reread_smoking",
      retrievalJobId: `run_smoking_${generation}-batch-0`,
      retrievalProtocol: "query-slices-receipts-v3" as const,
      evidenceRepresentation: "original-json-v1" as const,
      sourceSystem: "epic-fhir" as const,
      fhirBaseUrlHash: hashClinicalFhirBaseUrl("https://synthetic-smoking.example.test/r4"),
      patientIdHash: hashClinicalFhirPatientId("synthetic-reread-patient"),
      fetchedAt,
      generation,
      requestedScopes: ["patient/Observation.read", "offline_access"],
      grantedScopes: ["patient/Observation.read", "offline_access"],
      retrievalSlices: [slice],
      completedRetrievalSlices: [],
      batch: { runId: `run_smoking_${generation}`, index: 0 },
      pages: [{
        queryScopeId: slice.queryScopeId,
        sliceId: slice.sliceId,
        resourceType: "Observation" as const,
        content: JSON.stringify({ resourceType: "Bundle", type: "searchset", entry: resources.map((resource) => ({ resource })) }),
      }],
      documentAttachments: [],
      attachments: [],
      assertCurrent: async () => {},
    });

    // Day 1: import Smoking History and complete its structured enrichment fact.
    const day1 = await importClinicalFhirSnapshot(makeSocialSnapshot(1, "2026-12-08T01:15:00.000Z", [smokingObs("2026-12-07")]), 0);
    expect(day1.canonical.createdCount).toBe(1);
    expect(day1.structuredEnrichmentSources).toHaveLength(1);
    const job = await enqueueClinicalEnrichment({
      vaultRoot,
      manifestPath: day1.manifestPath,
      manifestSha256: day1.manifestSha256,
      structuredSources: day1.structuredEnrichmentSources,
    });
    const work = await readNextClinicalEnrichment({ vaultRoot, jobId: job.jobId });
    if (work?.status !== "extract") throw new Error(`Expected extract work, got ${work?.status}`);
    await persistClinicalEnrichmentProposals({
      vaultRoot,
      jobId: job.jobId,
      sourceSha256: work.source.sha256,
      page: 1,
      totalPages: 1,
      outputs: {
        labs: empty,
        measurements: empty,
        history: {
          status: "complete",
          records: [{
            dateBasis: "document",
            dateEvidence: "2024-10-25T04:00:00Z",
            excerpt: "Never",
            payload: {
              kind: "note",
              occurredAt: "2024-10-25T04:00:00.000Z",
              title: "Smoking status: Never",
              note: "Tobacco smoking status: Never.",
              noteType: "clinical_fact",
              clinicalFact: {
                category: "social-history",
                label: "Smoking History",
                subject: "member",
                clinicalDate: "2024-10-25T04:00:00.000Z",
                statement: "Tobacco smoking status: Never.",
                value: "Never",
                status: "final",
              },
            },
          }],
        },
      },
    });
    await applyClinicalEnrichmentProposals({ vaultRoot, jobId: job.jobId });
    await readNextClinicalEnrichment({ vaultRoot, jobId: job.jobId });
    expect(await readClinicalEnrichmentStatus({ vaultRoot, jobId: job.jobId })).toMatchObject({
      status: "complete",
      counts: { created: 1, held: 0 },
    });

    // Day 2: Epic bumps effectivePeriod.end to 2026-12-08 -> checkRepeatedClinicalPage elides the whole page.
    const day2Input = makeSocialSnapshot(2, "2026-12-09T01:15:00.000Z", [smokingObs("2026-12-08")]);
    const repeated = await checkRepeatedClinicalPage(day2Input, 0);
    expect(repeated).not.toBeNull();
    expect(repeated!.counts).toMatchObject({ rawFileCount: 0, supersededCount: 0, retractedCount: 0, createdCount: 0 });

    // Day 3: a sibling social-history Observation is added while Smoking History bumps end to 2026-12-09.
    // Smoking History must stay on Day 1's revision without superseding or retracting its derived fact.
    const alcoholObs = {
      resourceType: "Observation",
      id: "obs-alcohol-1",
      status: "final",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "social-history" }] }],
      code: { coding: [{ system: "http://loinc.org", code: "11331-6", display: "Alcohol Use History" }], text: "Alcohol Use History" },
      subject: { reference: "Patient/synthetic-reread-patient" },
      effectiveDateTime: "2024-10-25T04:00:00Z",
      valueCodeableConcept: { text: "No" },
    };
    const day3 = await importClinicalFhirSnapshot(
      makeSocialSnapshot(3, "2026-12-10T01:15:00.000Z", [smokingObs("2026-12-09"), alcoholObs]),
      0,
    );
    expect(day3.canonical).toMatchObject({ createdCount: 1, supersededCount: 0, retractedCount: 0 });

    // Day 5: a real historical end date (>1 day before fetchedAt) supersedes Smoking History and retracts its old fact.
    const day5 = await importClinicalFhirSnapshot(
      makeSocialSnapshot(4, "2026-12-12T01:15:00.000Z", [smokingObs("2026-12-08"), alcoholObs]),
      0,
    );
    expect(day5.canonical).toMatchObject({ supersededCount: 1, retractedCount: 1 });

    // Day 6: a genuine value change also supersedes even when effectivePeriod.end tracks the retrieval date.
    const changedSmoking = { ...smokingObs("2026-12-12"), valueCodeableConcept: { text: "Former" } };
    const day6 = await importClinicalFhirSnapshot(
      makeSocialSnapshot(5, "2026-12-13T01:15:00.000Z", [changedSmoking, alcoholObs]),
      0,
    );
    expect(day6.canonical).toMatchObject({ supersededCount: 1 });
  });

  it("keeps member-deleted smoking facts deleted across sibling changes, rejects same-revision end conflicts, and tolerates over-nested non-smoking resources", async () => {
    const vaultRoot = await vault();
    const slice = {
      queryScopeId: "observation-social-history",
      sliceId: "whole",
      resourceType: "Observation" as const,
      coverage: "whole-family" as const,
      queryFingerprint: "e".repeat(64),
    };
    const smokingObs = (end: string) => ({
      resourceType: "Observation",
      id: "obs-smoking-del",
      status: "final",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "social-history" }] }],
      code: { coding: [{ system: "http://loinc.org", code: "72166-2", display: "Tobacco smoking status" }], text: "Smoking History" },
      subject: { reference: "Patient/synthetic-reread-patient" },
      effectivePeriod: { start: "2024-10-25", end },
      issued: "2024-10-25T04:00:00Z",
      valueCodeableConcept: { text: "Never" },
    });
    const makeSnapshot = (generation: number, fetchedAt: string, resources: Record<string, unknown>[], runSuffix = "") => ({
      vaultRoot,
      connectionId: "conn_reread_smoking_edge",
      retrievalJobId: `run_smoking_edge_${generation}${runSuffix}-batch-0`,
      retrievalProtocol: "query-slices-receipts-v3" as const,
      evidenceRepresentation: "original-json-v1" as const,
      sourceSystem: "epic-fhir" as const,
      fhirBaseUrlHash: hashClinicalFhirBaseUrl("https://synthetic-smoking-edge.example.test/r4"),
      patientIdHash: hashClinicalFhirPatientId("synthetic-reread-patient"),
      fetchedAt,
      generation,
      requestedScopes: ["patient/Observation.read", "offline_access"],
      grantedScopes: ["patient/Observation.read", "offline_access"],
      retrievalSlices: [slice],
      completedRetrievalSlices: [],
      batch: { runId: `run_smoking_edge_${generation}${runSuffix}`, index: 0 },
      pages: [{
        queryScopeId: slice.queryScopeId,
        sliceId: slice.sliceId,
        resourceType: "Observation" as const,
        content: JSON.stringify({ resourceType: "Bundle", type: "searchset", entry: resources.map((resource) => ({ resource })) }),
      }],
      documentAttachments: [],
      attachments: [],
      assertCurrent: async () => {},
    });

    // 1. Day 1 imports Smoking History and derives one clinical_fact; member deletes that fact.
    const day1 = await importClinicalFhirSnapshot(makeSnapshot(1, "2026-12-08T01:15:00.000Z", [smokingObs("2026-12-07")]), 0);
    const job1 = await enqueueClinicalEnrichment({
      vaultRoot,
      manifestPath: day1.manifestPath,
      manifestSha256: day1.manifestSha256,
      structuredSources: day1.structuredEnrichmentSources,
    });
    const work1 = await readNextClinicalEnrichment({ vaultRoot, jobId: job1.jobId });
    if (work1?.status !== "extract") throw new Error(`Expected extract, got ${work1?.status}`);
    await persistClinicalEnrichmentProposals({
      vaultRoot,
      jobId: job1.jobId,
      sourceSha256: work1.source.sha256,
      page: 1,
      totalPages: 1,
      outputs: {
        labs: empty,
        measurements: empty,
        history: {
          status: "complete",
          records: [{
            dateBasis: "document",
            dateEvidence: "2024-10-25T04:00:00Z",
            excerpt: "Never",
            payload: {
              kind: "note",
              occurredAt: "2024-10-25T04:00:00.000Z",
              title: "Smoking status: Never",
              note: "Tobacco smoking status: Never.",
              noteType: "clinical_fact",
              clinicalFact: {
                category: "social-history",
                label: "Smoking History",
                subject: "member",
                clinicalDate: "2024-10-25T04:00:00.000Z",
                statement: "Tobacco smoking status: Never.",
                value: "Never",
                status: "final",
              },
            },
          }],
        },
      },
    });
    await applyClinicalEnrichmentProposals({ vaultRoot, jobId: job1.jobId });
    await readNextClinicalEnrichment({ vaultRoot, jobId: job1.jobId });
    const derivedFacts = (await listCanonicalEntities(vaultRoot, { family: "event", kinds: ["note"], limit: 50 }))
      .filter((entity) => entity.attributes.noteType === "clinical_fact");
    expect(derivedFacts).toHaveLength(1);
    await deleteEvent({ vaultRoot, eventId: derivedFacts[0]!.entityId });

    // 2. Day 2 adds a sibling observation while Smoking History moves effectivePeriod.end forward.
    // Running Day 2's enrichment must reuse Day 1's cached extraction + facet identity and NOT resurrect the deleted fact.
    const alcoholObs = {
      resourceType: "Observation",
      id: "obs-alcohol-del",
      status: "final",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "social-history" }] }],
      code: { coding: [{ system: "http://loinc.org", code: "11331-6", display: "Alcohol Use History" }], text: "Alcohol Use History" },
      subject: { reference: "Patient/synthetic-reread-patient" },
      effectiveDateTime: "2024-10-25T04:00:00Z",
      valueCodeableConcept: { text: "No" },
    };
    const day2 = await importClinicalFhirSnapshot(makeSnapshot(2, "2026-12-09T01:15:00.000Z", [smokingObs("2026-12-08"), alcoholObs]), 0);
    expect(day2.canonical).toMatchObject({ createdCount: 1, supersededCount: 0, retractedCount: 0 });
    const job2 = await enqueueClinicalEnrichment({
      vaultRoot,
      manifestPath: day2.manifestPath,
      manifestSha256: day2.manifestSha256,
      structuredSources: day2.structuredEnrichmentSources,
    });
    // First resource (Smoking History) hits Day 1's cache under canonicalSourceSha256 and advances without extracting or applying.
    expect(await readNextClinicalEnrichment({ vaultRoot, jobId: job2.jobId })).toEqual({ status: "advance", jobId: job2.jobId });
    const factsAfterSibling = (await listCanonicalEntities(vaultRoot, { family: "event", kinds: ["note"], limit: 50 }))
      .filter((entity) => entity.attributes.noteType === "clinical_fact");
    expect(factsAfterSibling).toHaveLength(0);

    // 3. Same-revision conflict at the same fetchedAt with a different eligible end must NOT be swallowed by same-revision-rendering.
    const conflictError = await importClinicalFhirSnapshot(
      makeSnapshot(1, "2026-12-08T01:15:00.000Z", [smokingObs("2026-12-08")], "_conflict"),
    ).catch((error: unknown) => error);
    expect(conflictError).toBeInstanceOf(Error);
    expect((conflictError as { cause?: { code?: string } }).cause?.code).toBe("EVENT_SOURCE_REVISION_CONFLICT");

    // 4. Deeply nested (>80 levels) non-smoking resource fails closed as unproven without throwing or breaking unchanged siblings.
    let nested: Record<string, unknown> = { leaf: "v1" };
    for (let depth = 0; depth < 85; depth++) nested = { extension: [nested] };
    const deepObs = (val: string) => ({
      resourceType: "Observation",
      id: "obs-deep-1",
      status: "final",
      code: { text: "Deep" },
      subject: { reference: "Patient/synthetic-reread-patient" },
      effectiveDateTime: "2024-10-25T04:00:00Z",
      valueString: val,
      extension: [nested],
    });
    await importClinicalFhirSnapshot(makeSnapshot(3, "2026-12-10T01:15:00.000Z", [smokingObs("2026-12-09"), deepObs("v1")]));
    const deepLater = await importClinicalFhirSnapshot(makeSnapshot(4, "2026-12-11T01:15:00.000Z", [smokingObs("2026-12-10"), deepObs("v1")]));
    // Only the over-nested observation supersedes; the shallow Smoking History sibling still proves unchanged.
    expect(deepLater.canonical).toMatchObject({ supersededCount: 1 });

    // 5. An elided forward Smoking History read records its observed end so a subsequent backward correction is NOT elided.
    const backVault = await vault();
    const makeBackSnap = (generation: number, fetchedAt: string, end: string) => ({
      ...makeSnapshot(generation, fetchedAt, [smokingObs(end)]),
      vaultRoot: backVault,
      connectionId: "conn_reread_back",
      retrievalJobId: `run_back_${generation}-batch-0`,
      batch: { runId: `run_back_${generation}`, index: 0 },
    });
    const b1 = await importClinicalFhirSnapshot(makeBackSnap(1, "2026-06-10T23:00:00.000Z", "2026-06-10"), 0);
    const bJob = await enqueueClinicalEnrichment({
      vaultRoot: backVault,
      manifestPath: b1.manifestPath,
      manifestSha256: b1.manifestSha256,
      structuredSources: b1.structuredEnrichmentSources,
    });
    const bWork = await readNextClinicalEnrichment({ vaultRoot: backVault, jobId: bJob.jobId });
    if (bWork?.status !== "extract") throw new Error(`Expected extract, got ${bWork?.status}`);
    await persistClinicalEnrichmentProposals({
      vaultRoot: backVault,
      jobId: bJob.jobId,
      sourceSha256: bWork.source.sha256,
      page: 1,
      totalPages: 1,
      outputs: {
        labs: empty,
        measurements: empty,
        history: {
          status: "complete",
          records: [{
            dateBasis: "document",
            dateEvidence: "2024-10-25T04:00:00Z",
            excerpt: '"end": "2026-06-10"',
            payload: {
              kind: "note",
              occurredAt: "2024-10-25T04:00:00.000Z",
              title: "Smoking status: Never",
              note: "Tobacco smoking status: Never.",
              noteType: "clinical_fact",
              clinicalFact: {
                category: "social-history",
                label: "Smoking History",
                subject: "member",
                clinicalDate: "2024-10-25T04:00:00.000Z",
                statement: "Tobacco smoking status: Never.",
                value: "Never",
                status: "final",
              },
            },
          }],
        },
      },
    });
    await applyClinicalEnrichmentProposals({ vaultRoot: backVault, jobId: bJob.jobId });
    await readNextClinicalEnrichment({ vaultRoot: backVault, jobId: bJob.jobId });
    // Forward read to Jun 12 elides and records observedSmokingEnds = Jun 12.
    expect(await checkRepeatedClinicalPage(makeBackSnap(2, "2026-06-12T01:00:00.000Z", "2026-06-12"), 0)).not.toBeNull();
    // Subsequent backward correction to Jun 11 MUST NOT elide.
    expect(await checkRepeatedClinicalPage(makeBackSnap(3, "2026-06-12T02:00:00.000Z", "2026-06-11"), 0)).toBeNull();

    // 6. Cached proposal whose literal excerpt quoted Day 1's end ("2026-06-10") still passes without holding on a forward sibling import.
    const bSibling = await importClinicalFhirSnapshot({
      ...makeBackSnap(4, "2026-06-12T03:00:00.000Z", "2026-06-12"),
      pages: [{
        queryScopeId: slice.queryScopeId,
        sliceId: slice.sliceId,
        resourceType: "Observation" as const,
        content: JSON.stringify({ resourceType: "Bundle", type: "searchset", entry: [{ resource: smokingObs("2026-06-12") }, { resource: alcoholObs }] }),
      }],
    });
    const bSibJob = await enqueueClinicalEnrichment({
      vaultRoot: backVault,
      manifestPath: bSibling.manifestPath,
      manifestSha256: bSibling.manifestSha256,
      structuredSources: bSibling.structuredEnrichmentSources,
    });
    expect(await readNextClinicalEnrichment({ vaultRoot: backVault, jobId: bSibJob.jobId })).toEqual({ status: "advance", jobId: bSibJob.jobId });
    expect((await readClinicalEnrichmentStatus({ vaultRoot: backVault, jobId: bSibJob.jobId })).counts.held).toBe(0);
  });
});
