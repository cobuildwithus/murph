import { createHash, randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  buildEpicBetaRetrievalPlan,
  buildEpicDailyRetrievalPlan,
  EPIC_ACQUISITION_POLICY,
  EPIC_BETA_FHIR_PAGE_COUNT,
} from "@/src/lib/clinical-records/epic-policy";
import {
  clinicalFhirRetrievalPlanSchema,
  hashClinicalFhirBaseUrl,
  type ClinicalFhirRetrievalPlan,
  hashClinicalFhirPatientId,
  type ClinicalDocumentAttachment,
  type ClinicalFhirRetrievalSlice,
} from "@murphai/clinical-records";
import { CLINICAL_RECEIPT_PROTOCOL } from "@murphai/clinical-records/retrieval-limits";
import {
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
import {
  chunkClinicalRawRetirement,
  classifyClinicalRawRetirement,
  recheckClinicalRawRetirementUnderLocks,
  retireClinicalRawBatches,
} from "@murphai/vault-usecases/clinical-duplicate-cleanup";
import {
  enqueueClinicalEnrichment,
  readClinicalEnrichmentStatus,
  readNextClinicalEnrichment,
} from "@murphai/vault-usecases/clinical-enrichment";
import {
  checkRepeatedClinicalPage,
  importAppleHealthClinicalBatch,
  importClinicalFhirSnapshot,
  type ClinicalFhirSnapshotAttachment,
  type ClinicalFhirSnapshotImportInput,
} from "@murphai/vault-usecases/clinical-records";
import { afterEach, describe, expect, it } from "vitest";

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    await rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function searchBundle(resources: unknown[], id: string, fetchedAt: string, baseUrl: string): string {
  return JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    id,
    meta: { lastUpdated: fetchedAt },
    link: [{ relation: "self", url: `${baseUrl}/search?run=${id}` }],
    total: resources.length,
    entry: resources.map((resource, index) => ({
      fullUrl: `urn:uuid:00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      resource,
    })),
  });
}

function summaryXml(connTag: string, generation: number): Buffer {
  const genDate = `2026120${generation}010000+0000`;
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>
<ClinicalDocument xmlns="urn:hl7-org:v3">
  <id root="1.2.840.114350.${connTag}.${generation}"/>
  <versionNumber value="${generation}"/>
  <effectiveTime value="${genDate}"/>
  <author><time value="${genDate}"/></author>
  <component><structuredBody><component><section>
    <id root="2.2.840.114350.${connTag}.${generation}"/>
    <text>Synthetic clinical summary for ${connTag}: Resting heart rate 66 bpm.</text>
  </section></component></structuredBody></component>
</ClinicalDocument>`,
    "utf8",
  );
}

interface ConnectionFixture {
  connectionId: string;
  tag: string;
  baseUrl: string;
  fhirBaseUrlHash: string;
  patientId: string;
  patientIdHash: string;
}

function makeConnection(tag: string, suffix: string): ConnectionFixture {
  const baseUrl = `https://epic-synthetic-${suffix}.example.test/api/FHIR/R4`;
  const patientId = `synthetic-patient-${suffix}`;
  return {
    connectionId: `conn_epic_${suffix}`,
    tag,
    baseUrl,
    fhirBaseUrlHash: hashClinicalFhirBaseUrl(baseUrl),
    patientId,
    patientIdHash: hashClinicalFhirPatientId(patientId),
  };
}

function pagePayloadForSlice(
  conn: ConnectionFixture,
  slice: ClinicalFhirRetrievalSlice,
  generation: number,
  fetchedAt: string,
): {
  content: string;
  documentAttachments?: ClinicalDocumentAttachment[];
  attachments?: ClinicalFhirSnapshotAttachment[];
} {
  const bundleId = `${conn.connectionId}-g${generation}-${slice.queryScopeId}`;
  if (slice.queryScopeId === "patient-demographics") {
    return {
      content: JSON.stringify({
        resourceType: "Patient",
        id: conn.patientId,
        meta: { lastUpdated: "2026-01-15T00:00:00.000Z" },
        gender: "female",
        birthDate: "1990-01-01",
      }),
    };
  }
  if (slice.queryScopeId === "laboratory-observations") {
    return {
      content: searchBundle(
        [
          {
            resourceType: "Observation",
            id: `lab-glucose-${conn.tag}`,
            status: "final",
            meta: { lastUpdated: "2026-11-01T10:00:00.000Z" },
            subject: { reference: `Patient/${conn.patientId}` },
            effectiveDateTime: "2026-11-01T09:00:00.000Z",
            category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "laboratory" }] }],
            code: { coding: [{ system: "http://loinc.org", code: "2345-7", display: "Glucose" }], text: "Glucose" },
            valueQuantity: { value: conn.tag === "1" ? 95 : 104, unit: "mg/dL", system: "http://unitsofmeasure.org", code: "mg/dL" },
          },
        ],
        bundleId,
        fetchedAt,
        conn.baseUrl,
      ),
    };
  }
  if (slice.queryScopeId === "vital-sign-observations") {
    // Non-empty in both whole-family and daily-<date> bounded windows!
    return {
      content: searchBundle(
        [
          {
            resourceType: "Observation",
            id: `vital-height-${conn.tag}`,
            status: "final",
            meta: { lastUpdated: "2026-11-02T10:00:00.000Z" },
            subject: { reference: `Patient/${conn.patientId}` },
            effectiveDateTime: "2026-11-02T09:00:00.000Z",
            category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
            code: { coding: [{ system: "http://loinc.org", code: "8302-2" }] },
            valueQuantity: { value: conn.tag === "1" ? 170 : 178, unit: "cm", system: "http://unitsofmeasure.org", code: "cm" },
          },
        ],
        bundleId,
        fetchedAt,
        conn.baseUrl,
      ),
    };
  }
  if (slice.queryScopeId === "document-references-summaries") {
    const docSummary = {
      resourceType: "DocumentReference",
      id: `doc-summary-${conn.tag}`,
      status: "current",
      meta: { lastUpdated: "2026-11-03T10:00:00.000Z" },
      date: "2026-11-03T09:00:00.000Z",
      subject: { reference: `Patient/${conn.patientId}` },
      content: [{ attachment: { contentType: "application/xml", url: `Binary/doc-summary-${conn.tag}` } }],
    };
    const docBlocked = {
      resourceType: "DocumentReference",
      id: `doc-held-${conn.tag}`,
      status: "current",
      meta: { lastUpdated: "2026-11-03T10:00:00.000Z" },
      date: "2026-11-03T09:00:00.000Z",
      subject: { reference: `Patient/${conn.patientId}` },
      content: [{ attachment: { contentType: "application/pdf", url: `Binary/doc-held-${conn.tag}` } }],
    };
    const content = searchBundle([docSummary, docBlocked], bundleId, fetchedAt, conn.baseUrl);
    const parentPageSha256 = sha256(content);
    const xmlBytes = summaryXml(conn.tag, generation);
    const xmlSha = sha256(xmlBytes);
    const relativePath = `attachments/${xmlSha}.bin`;
    return {
      content,
      documentAttachments: [
        {
          parentPageSha256,
          resourceType: "DocumentReference",
          resourceId: `doc-summary-${conn.tag}`,
          attachmentIndex: 0,
          status: "downloaded",
          relativePath,
          mediaType: "application/xml",
          sha256: xmlSha,
          byteLength: xmlBytes.length,
        },
        {
          parentPageSha256,
          resourceType: "DocumentReference",
          resourceId: `doc-held-${conn.tag}`,
          attachmentIndex: 0,
          status: "unavailable",
          errorCode: "provider_unavailable",
        },
      ],
      attachments: [{ relativePath, contentBase64: xmlBytes.toString("base64") }],
    };
  }
  // Empty bounded windows (e.g. immunizations, observation-assessments, document-references-notes) and other whole scopes
  return { content: searchBundle([], bundleId, fetchedAt, conn.baseUrl) };
}

describe("Epic fidelity fixture with real Epic retrieval planner", () => {
  it("retires unnamed duplicate pages across two Epic connections while preserving parity, repeat elision, and later Apple pairing", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-epic-fidelity-"));
    tempRoots.push(vaultRoot);
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: "2020-01-01T00:00:00.000Z" });

    const connA = makeConnection("1", "alpha");
    const connB = makeConnection("2", "beta");
    const connections = [connA, connB];

    const requestedScopes = [
      "openid",
      "fhirUser",
      "offline_access",
      "patient/Patient.read",
      "patient/Observation.read",
      "patient/DocumentReference.read",
      "patient/Immunization.read",
    ];

    const gen1FrozenAt = new Date("2026-12-01T01:00:00.000Z");
    const gen1Plan = buildEpicBetaRetrievalPlan({
      hospitalApprovedImports: true,
      frozenAt: gen1FrozenAt,
      pageCount: EPIC_BETA_FHIR_PAGE_COUNT,
      resourceTypes: ["Patient", "Observation", "DocumentReference", "Immunization"],
    });

    // Keep a realistic subset that exercises Patient (reviewDecisionCount >= 1), whole-family labs,
    // whole-family document-references-summaries (regenerated XML + #5688 blocked), non-empty bounded vital-sign-observations,
    // and empty bounded immunizations + document-references-notes!
    const selectedScopeIds = new Set([
      "patient-demographics",
      "laboratory-observations",
      "vital-sign-observations",
      "document-references-summaries",
      "document-references-notes",
      "immunizations",
    ]);
    const filteredGen1Plan = {
      ...gen1Plan,
      slices: gen1Plan.slices.filter((slice) => selectedScopeIds.has(slice.queryScopeId)),
    };
    expect(filteredGen1Plan.slices).toHaveLength(6);

    const generationDates: Record<number, string> = {
      1: "2026-12-01T01:00:00.000Z",
      2: "2026-12-02T01:00:00.000Z",
      3: "2026-12-03T01:00:00.000Z",
      4: "2026-12-04T01:00:00.000Z",
      5: "2026-12-05T01:00:00.000Z",
      6: "2026-12-06T01:00:00.000Z",
      7: "2026-12-07T01:00:00.000Z", // Dec 7 whole-family baseline, the latest retrieval
    };

    let sawPatientReviewDecision = false;
    let sawBoundedWindowSlice = false;
    let blockedJobCount = 0;

    for (const conn of connections) {
      for (let generation = 1; generation <= 7; generation += 1) {
        const fetchedAt = generationDates[generation]!;
        const plan =
          generation === 1
            ? filteredGen1Plan
            : historicEpicDailyPlan(filteredGen1Plan, new Date(fetchedAt), generation);
        expect(plan.slices).toHaveLength(6);

        const runId = `${conn.connectionId}_run_gen_${generation}`;
        let previous: { manifestPath: string; sha256: string } | undefined;

        for (let batchIndex = 0; batchIndex < plan.slices.length; batchIndex += 1) {
          const slice = plan.slices[batchIndex]!;
          if (slice.coverage === "bounded-window") {
            expect(slice.sliceId).toMatch(/^daily-2026-12-0[2-6]$/u);
            sawBoundedWindowSlice = true;
          }
          const payload = pagePayloadForSlice(conn, slice, generation, fetchedAt);
          const snapshotInput: ClinicalFhirSnapshotImportInput = {
            vaultRoot,
            connectionId: conn.connectionId,
            retrievalJobId: `${runId}-batch-${batchIndex}`,
            retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
            evidenceRepresentation: "original-json-v1",
            sourceSystem: "epic-fhir",
            fhirBaseUrlHash: conn.fhirBaseUrlHash,
            patientIdHash: conn.patientIdHash,
            fetchedAt,
            generation,
            requestedScopes,
            grantedScopes: requestedScopes,
            retrievalSlices: [slice],
            completedRetrievalSlices: [],
            batch: {
              runId,
              index: batchIndex,
              ...(previous ? { previous } : {}),
            },
            pages: [
              {
                queryScopeId: slice.queryScopeId,
                sliceId: slice.sliceId,
                resourceType: slice.resourceType,
                content: payload.content,
              },
            ],
            ...(payload.documentAttachments ? { documentAttachments: payload.documentAttachments, attachments: payload.attachments } : {}),
            assertCurrent: async () => {},
          };

          // Remember repeat-evidence locators for Dec 7 gen-7 baseline
          const result = await importClinicalFhirSnapshot(snapshotInput, generation === 7 ? 0 : undefined);
          previous = { manifestPath: result.manifestPath, sha256: result.manifestSha256 };

          if (slice.queryScopeId === "patient-demographics" && result.reviewDecisionCount >= 1) {
            sawPatientReviewDecision = true;
          }

          // Simulate #5688 terminal blocked enrichment job on gens 2..6 summary batch
          if (slice.queryScopeId === "document-references-summaries" && generation >= 2 && generation <= 6) {
            const { jobId } = await enqueueClinicalEnrichment({
              vaultRoot,
              manifestPath: result.manifestPath,
              manifestSha256: result.manifestSha256,
              keptAttachments: result.keptDocumentAttachments,
            });
            const jobFile = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment", `${jobId}.json`);
            const job = JSON.parse(await readFile(jobFile, "utf8"));
            job.status = "blocked";
            job.counts.held = 1;
            job.reason = "Some clinical document records require review.";
            await writeFile(jobFile, JSON.stringify(job, null, 2));
            await readNextClinicalEnrichment({ vaultRoot, jobId });
            expect((await readClinicalEnrichmentStatus({ vaultRoot, jobId })).status).toBe("blocked");
            blockedJobCount += 1;
          }
        }

        // After gen 1 on connA, import an Apple Health batch matching connA's vital sign -> creates Apple witness into gen 1
        if (conn === connA && generation === 1) {
          const applePayload = Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              enrollmentId: randomUUID(),
              batchId: randomUUID(),
              clinicalType: "vitalSignRecord",
              chart: {
                sourceBundleHash: "a".repeat(64),
                fhirBaseUrlHash: connA.fhirBaseUrlHash,
                patientIdHash: connA.patientIdHash,
              },
              records: [
                {
                  release: "R4",
                  resourceJson: JSON.stringify({
                    resourceType: "Observation",
                    id: "vital-height-1",
                    status: "final",
                    meta: { lastUpdated: "2026-11-02T10:00:00.000Z" },
                    subject: { reference: `Patient/${connA.patientId}` },
                    effectiveDateTime: "2026-11-02T09:00:00.000Z",
                    category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
                    code: { coding: [{ system: "http://loinc.org", code: "8302-2" }] },
                    valueQuantity: { value: 170, unit: "cm", system: "http://unitsofmeasure.org", code: "cm" },
                  }),
                },
              ],
            }),
          );
          const appleImport = await importAppleHealthClinicalBatch({
            vaultRoot,
            body: applePayload,
            acceptedAt: "2026-12-01T12:00:00.000Z",
            assertCurrent: async () => {},
          });
          expect(appleImport.snapshot?.receipt.witnesses?.length).toBe(1);
        }
      }
    }

    expect(sawPatientReviewDecision).toBe(true);
    expect(sawBoundedWindowSlice).toBe(true);
    expect(blockedJobCount).toBe(10);

    // Clone untouched control copy BEFORE cleanup
    const controlVault = await mkdtemp(path.join(tmpdir(), "murph-epic-fidelity-control-"));
    tempRoots.push(controlVault);
    await cp(vaultRoot, controlVault, { recursive: true });

    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const retired = classification.retirableBatches.flatMap((batch) => batch.files.map((file) => file.relativePath));
    expect(classification.unreadablePins).toBe(false);
    // Every run here has bound receipts, so all 36 pages holding versioned resources stay
    // as receipt_ref; pages with none (empty windows, unversioned resources) go. Epic
    // regenerates summary XML each day; the latest copy says the same under new stamps, so
    // every earlier copy goes too (including the live record's copy, recording its content
    // digest in retired.json).
    expect(classification.retirableFileCount).toBe(48);
    expect(classification.keptFileCounts).toEqual({ receipt_ref: 36 });
    expect(retired.filter((file) => file.includes("/attachments/"))).toHaveLength(12);
    expect(retired.some((file) => file.includes("_run_gen_7-"))).toBe(false);

    const rechecked = await recheckClinicalRawRetirementUnderLocks({ vaultRoot, classification });
    expect(rechecked).toEqual(classification.retirableBatches);
    for (const batches of chunkClinicalRawRetirement(rechecked)) {
      await retireClinicalRawBatches({ vaultRoot, batches, retiredAt: "2026-12-08T00:00:00.000Z" });
    }
    for (const file of retired) await expect(stat(path.join(vaultRoot, file))).rejects.toThrow();

    // validateVault passes + entities, metrics, aliases, and normalized export content match control
    expect((await validateVault({ vaultRoot })).valid).toBe(true);

    const nonAuditEntities = async (root: string) =>
      (await listCanonicalEntities(root, { limit: 500 }))
        .filter((entity) => entity.family !== "audit")
        .sort((a, b) => a.entityId.localeCompare(b.entityId));
    expect(await nonAuditEntities(vaultRoot)).toEqual(await nonAuditEntities(controlVault));
    expect(await listMetricPoints(vaultRoot, { limit: 500 })).toEqual(await listMetricPoints(controlVault, { limit: 500 }));
    expect(await readClinicalPresentationAliases(vaultRoot)).toEqual(await readClinicalPresentationAliases(controlVault));

    const normalizeExport = async (root: string) => {
      const model = await readVaultTolerant(root);
      const pack = buildExportPack(model, { packId: "epic-parity", generatedAt: "2026-12-08T00:00:00.000Z" });
      return {
        health: pack.health,
        journalEntries: pack.journalEntries,
        dailySampleSummaries: pack.dailySampleSummaries,
        entities: pack.entities.filter((e) => e.family !== "audit"),
      };
    };
    expect(await normalizeExport(vaultRoot)).toEqual(await normalizeExport(controlVault));

    // Next same-slice repeat (gen 8 whole slices) publishes 0 raw files via repeat-evidence baseline
    const labSlice = filteredGen1Plan.slices.find((s) => s.queryScopeId === "laboratory-observations")!;
    const labPayload = pagePayloadForSlice(connA, labSlice, 8, "2026-12-08T01:00:00.000Z");
    const repeat = await checkRepeatedClinicalPage(
      {
        vaultRoot,
        connectionId: connA.connectionId,
        retrievalJobId: "conn_epic_alpha_run_gen_8-batch-0",
        retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
        evidenceRepresentation: "original-json-v1",
        sourceSystem: "epic-fhir",
        fhirBaseUrlHash: connA.fhirBaseUrlHash,
        patientIdHash: connA.patientIdHash,
        fetchedAt: "2026-12-08T01:00:00.000Z",
        generation: 8,
        requestedScopes,
        grantedScopes: requestedScopes,
        retrievalSlices: [labSlice],
        completedRetrievalSlices: [],
        batch: { runId: "conn_epic_alpha_run_gen_8", index: 0 },
        pages: [{ queryScopeId: labSlice.queryScopeId, sliceId: labSlice.sliceId, resourceType: labSlice.resourceType, content: labPayload.content }],
        assertCurrent: async () => {},
      },
      0,
    );
    expect(repeat).not.toBeNull();
    expect(repeat!.counts.rawFileCount).toBe(0);

    // Later Apple Health import on connB pairs cleanly against surviving keeper bindings!
    const appleLater = await importAppleHealthClinicalBatch({
      vaultRoot,
      body: Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          enrollmentId: randomUUID(),
          batchId: randomUUID(),
          clinicalType: "vitalSignRecord",
          chart: {
            sourceBundleHash: "d".repeat(64),
            fhirBaseUrlHash: connB.fhirBaseUrlHash,
            patientIdHash: connB.patientIdHash,
          },
          records: [
            {
              release: "R4",
              resourceJson: JSON.stringify({
                resourceType: "Observation",
                id: "vital-height-2",
                status: "final",
                meta: { lastUpdated: "2026-11-02T10:00:00.000Z" },
                subject: { reference: `Patient/${connB.patientId}` },
                effectiveDateTime: "2026-11-02T09:00:00.000Z",
                category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
                code: { coding: [{ system: "http://loinc.org", code: "8302-2" }] },
                valueQuantity: { value: 178, unit: "cm", system: "http://unitsofmeasure.org", code: "cm" },
              }),
            },
          ],
        }),
      ),
      acceptedAt: "2026-12-08T02:00:00.000Z",
      assertCurrent: async () => {},
    });
    expect(appleLater.r4).toBe(1);
    expect(appleLater.snapshot?.receipt.witnesses?.length).toBe(1);
  }, 180_000);
});

/** A plan as daily sync built it before every Epic check asked for the whole history. */
function historicEpicDailyPlan(previous: ClinicalFhirRetrievalPlan, now: Date, generation: number): ClinicalFhirRetrievalPlan {
  const daily = buildEpicDailyRetrievalPlan(previous)!;
  if (generation % 7 === 0) return daily;
  const windowed = new Set(EPIC_ACQUISITION_POLICY.queries.filter((query) => query.legacyWindowParameter).map((query) => query.queryScopeId));
  return clinicalFhirRetrievalPlanSchema.parse({ ...daily, slices: daily.slices.map((slice) => windowed.has(slice.queryScopeId)
    ? { ...slice, coverage: "bounded-window", sliceId: `daily-${now.toISOString().slice(0, 10)}`,
        from: new Date(now.getTime() - 7 * 86_400_000).toISOString(), to: new Date(now.getTime() + 86_400_000).toISOString() }
    : slice) });
}
