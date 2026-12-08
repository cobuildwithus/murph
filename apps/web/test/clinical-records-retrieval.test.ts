import { ATHENA_PREVIEW_ENTRY } from "@/src/lib/clinical-records/athena-integration";
import { buildAthenaRetrievalPlan } from "@/src/lib/clinical-records/athena-policy";
import * as clinicalErrors from "@/src/lib/clinical-records/errors";
import { getHostedDomainRootUnwrapCache } from "../src/lib/hosted-crypto/domain-root-unwrap-cache";
import * as clinicalDocuments from "@/src/lib/clinical-records/documents";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { initializeVault } from "@murphai/core";
import { importClinicalFhirSnapshot, type ClinicalFhirSnapshotPage } from "@murphai/vault-usecases/clinical-records";
import {
  parseHostedClinicalRecordsFetchDocumentResponse,
  parseHostedClinicalRecordsFetchPageRequest,
  parseHostedClinicalRecordsFetchPageResponse,
  parseHostedClinicalRecordsReadRunResponse,
  parseHostedClinicalRecordsRecordOutcomeRequest,
} from "@murphai/hosted-execution/clinical-records";
import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE,
  clinicalFhirRetrievalSliceSchema,
  hashClinicalFhirPageUrl,
  hashClinicalFhirPatientId,
  type ClinicalFhirRetrievalSlice,
} from "@murphai/clinical-records";
import { createClinicalVendorSimulator, oracleWireProfile } from "./support/clinical-vendor-simulator";
import baseline from "./fixtures/clinical-records-query-baseline.json";
import type { HostedClinicalRecordsFetchPageRequest } from "@murphai/hosted-execution/clinical-records";

import {
  buildEpicBetaRetrievalPlan,
  EPIC_BETA_FHIR_PAGE_COUNT,
} from "@/src/lib/clinical-records/epic-policy";
import { buildOracleDailyRetrievalPlan, buildOracleRetrievalPlan } from "@/src/lib/clinical-records/oracle-policy";

const mocks = vi.hoisted(() => ({
  getPrisma: vi.fn(),
  readClinicalTransportAccess: vi.fn(),
  hasClinicalProcessorApprovals: vi.fn(),
  openClinicalConnectionFhirBaseUrl: vi.fn(),
  openClinicalConnectionSecret: vi.fn(),
  openClinicalPageCursor: vi.fn(),
  sealClinicalPageCursor: vi.fn(),
  sealClinicalDocumentTicket: vi.fn(),
  openClinicalDocumentTicket: vi.fn(),
}));

vi.mock("@/src/lib/clinical-records/processor-registry", () => ({ hasClinicalProcessorApprovals: mocks.hasClinicalProcessorApprovals }));
vi.mock("@/src/lib/clinical-records/transport-access", () => ({ readClinicalTransportAccess: mocks.readClinicalTransportAccess }));

vi.mock("@/src/lib/prisma", () => ({ getPrisma: mocks.getPrisma }));
vi.mock("@/src/lib/clinical-records/secrets", () => ({
  openClinicalConnectionFhirBaseUrl: mocks.openClinicalConnectionFhirBaseUrl,
  openClinicalConnectionSecret: mocks.openClinicalConnectionSecret,
  openClinicalPageCursor: mocks.openClinicalPageCursor,
  sealClinicalPageCursor: mocks.sealClinicalPageCursor,
  sealClinicalDocumentTicket: mocks.sealClinicalDocumentTicket,
  openClinicalDocumentTicket: mocks.openClinicalDocumentTicket,
}));
vi.mock("@/src/lib/hosted-mailbox/store", () => ({
  appendHostedMailboxEnvelopeTx: vi.fn(),
}));
vi.mock("@/src/lib/hosted-orchestration/signal-runtime", () => ({
  signalHostedMailboxAppendRuntime: vi.fn(),
}));

import {
  fetchClinicalRetrievalPage,
  fetchClinicalRetrievalDocument,
  readClinicalRetrievalRun,
  recordClinicalRetrievalOutcome,
} from "@/src/lib/clinical-records/retrieval";

const MEMBER_ID = "member_clinical_1";
const RUN_ID = "crr_run_1";
const CONNECTION_ID = "crc_connection_1";

describe("Clinical Records retrieval control plane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", "");
    mocks.readClinicalTransportAccess.mockResolvedValue(true);
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([false, true])("gates a frozen restricted query before provider egress (approved=%s)", async (approved) => {
    const harness = createHarness(["Patient"]);
    const plan = buildEpicBetaRetrievalPlan({ hospitalApprovedImports: true,
      frozenAt: new Date("2026-09-15T12:00:00Z"), pageCount: "100", resourceTypes: ["FamilyMemberHistory"] });
    harness.state.run.retrievalPlanJson = plan;
    harness.state.run.grantedScopesJson = ["patient/FamilyMemberHistory.s"];
    const slice = plan.slices[0]!;
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", approved ? "epic-test" : "epic-other");
    const fetchImpl = vi.fn(async () => fhirResponse({ resourceType: "Bundle", entry: [] }));
    const result = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: {
      cursor: null, generation: 1, requestId: "approved-family", resourceType: slice.resourceType, runId: RUN_ID,
      retrievalProtocol: "query-slices-v2", queryScopeId: slice.queryScopeId, queryFingerprint: slice.queryFingerprint, sliceId: slice.sliceId,
    } });
    expect(result.status).toBe(approved ? "page" : "unavailable");
    expect(fetchImpl).toHaveBeenCalledTimes(approved ? 1 : 0);
    if (!approved) expect(result).toEqual({ status: "unavailable", errorCode: "hospital-approval-required", retryable: false });
  });

  it("shares one request-scoped root across all ticket seals on a page", async () => {
    const harness = createHarness(["DocumentReference"]);
    const plan = buildEpicBetaRetrievalPlan({ hospitalApprovedImports: true,
      frozenAt: new Date("2026-09-15T12:00:00Z"), pageCount: "100", resourceTypes: ["DocumentReference"] });
    harness.state.run.retrievalPlanJson = plan;
    harness.state.run.grantedScopesJson = ["patient/DocumentReference.s", "patient/Binary.r"];
    const slice = plan.slices.find((entry) => entry.queryScopeId === "document-references-imaging")!;
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", "epic-test");
    const caches = new Set<ReturnType<typeof getHostedDomainRootUnwrapCache>>();
    mocks.sealClinicalDocumentTicket.mockImplementation(async () => {
      caches.add(getHostedDomainRootUnwrapCache());
      return "opaque-test-ticket";
    });
    const content = Array.from({ length: 12 }, (_, index) => ({
      attachment: { url: `Binary/scan-${index}`, contentType: "text/plain", size: 8 },
    }));
    const fetchImpl = vi.fn(async () => fhirResponse({ resourceType: "Bundle", entry: [{ resource: {
      resourceType: "DocumentReference", id: "batch-scan", status: "current",
      meta: { lastUpdated: "2026-09-15T12:00:00Z" }, subject: { reference: "Patient/patient-1" }, content,
    } }] }));
    const page = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: {
      cursor: null, generation: 1, requestId: "restricted-document", resourceType: "DocumentReference", runId: RUN_ID,
      retrievalProtocol: "query-slices-v2", queryScopeId: slice.queryScopeId, queryFingerprint: slice.queryFingerprint, sliceId: slice.sliceId,
    } });
    expect(page.status === "page" && page.documents?.length).toBe(12);
    expect(mocks.sealClinicalDocumentTicket).toHaveBeenCalledTimes(12);
    expect(caches.size).toBe(1);
    expect(caches.has(undefined)).toBe(false);
    expect(getHostedDomainRootUnwrapCache()).toBeUndefined();
  });

  it("revokes an issued restricted document ticket when the provider flag is removed", async () => {
    const harness = createHarness(["DocumentReference"]);
    const plan = buildEpicBetaRetrievalPlan({ hospitalApprovedImports: true,
      frozenAt: new Date("2026-09-15T12:00:00Z"), pageCount: "100", resourceTypes: ["DocumentReference"] });
    harness.state.run.retrievalPlanJson = plan;
    harness.state.run.grantedScopesJson = ["patient/DocumentReference.s", "patient/Binary.r"];
    const slice = plan.slices.find((entry) => entry.queryScopeId === "document-references-imaging")!;
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", "epic-test");
    const fetchImpl = vi.fn(async () => fhirResponse({ resourceType: "Bundle", entry: [{ resource: {
      resourceType: "DocumentReference", id: "report-1", status: "current",
      meta: { lastUpdated: "2026-09-15T12:00:00Z" },
      subject: { reference: "Patient/patient-1" }, content: [{ attachment: {
        url: "Binary/document-1", contentType: "text/plain", size: 13,
      } }],
    } }] }));
    const page = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: {
      cursor: null, generation: 1, requestId: "restricted-document", resourceType: "DocumentReference", runId: RUN_ID,
      retrievalProtocol: "query-slices-v2", queryScopeId: slice.queryScopeId, queryFingerprint: slice.queryFingerprint, sliceId: slice.sliceId,
    } });
    if (page.status !== "page" || !page.documents?.[0]?.ticket) throw new Error("Expected document ticket.");
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", "");
    const result = await fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl,
      request: { runId: RUN_ID, generation: 1, ticket: page.documents[0].ticket } });
    expect(result).toEqual({ status: "unavailable", errorCode: "hospital-approval-required", retryable: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("downloads linked Binary bytes with a run-bound ticket without altering raw pages or FHIR page counts", async () => {
    const harness = createHarness(["DocumentReference"]);
    harness.state.run.grantedScopesJson = ["patient/DocumentReference.read", "patient/Binary.read"];
    harness.state.run.connection.requiresProcessorApprovals = true;
    mocks.hasClinicalProcessorApprovals.mockResolvedValue(true);
    harness.state.run.egressBytes = 40 * 1024 * 1024;
    harness.state.run.providerRequestCount = 600;
    const parent = { resourceType: "DocumentReference", id: "note-1", status: "current",
      meta: { lastUpdated: "2026-09-10T12:00:00Z" }, subject: { reference: "Patient/patient-1" },
      content: [{ attachment: { url: "Binary/document-1", contentType: "text/plain", size: 13 } }] };
    const fetchImpl = vi.fn(async (url: URL | RequestInfo) => String(url).includes("/Binary/")
      ? fhirResponse({ resourceType: "Binary", id: "document-1", contentType: "text/plain", data: Buffer.from("Clinical note").toString("base64") })
      : fhirResponse({ resourceType: "Bundle", entry: [{ resource: parent }] }));
    const slice = buildEpicBetaRetrievalPlan({ frozenAt: new Date("2026-07-10T12:00:00Z"), pageCount: EPIC_BETA_FHIR_PAGE_COUNT, resourceTypes: ["DocumentReference"] }).slices[0]!;
    const page = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: {
      cursor: null, generation: 1, requestId: "documents-page", resourceType: "DocumentReference", runId: RUN_ID,
      retrievalProtocol: "query-slices-v2", queryScopeId: slice.queryScopeId, queryFingerprint: slice.queryFingerprint, sliceId: slice.sliceId,
    } });
    expect(page.status).toBe("page");
    if (page.status !== "page") throw new Error("Expected document page.");
    expect(JSON.parse(page.body).entry[0].resource).toEqual(parent);
    const descriptor = page.documents?.[0];
    expect(descriptor?.parentPageSha256).toBe(createHash("sha256").update(page.body).digest("hex"));
    if (!descriptor?.ticket) throw new Error("Expected an opaque document ticket.");
    const result = await fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl,
      request: { runId: RUN_ID, generation: 1, ticket: descriptor.ticket } });
    expect(result).toMatchObject({ status: "document", byteLength: 13, mediaType: "text/plain",
      contentBase64: Buffer.from("Clinical note").toString("base64") });
    expect(harness.state.run.pageCount).toBe(1);
    expect(harness.state.run.providerRequestCount).toBe(602);
    expect(fetchImpl).toHaveBeenLastCalledWith(new URL("https://fhir.example.test/FHIR/R4/Binary/document-1"),
      expect.objectContaining({ redirect: "manual", headers: expect.objectContaining({ Authorization: "Bearer access-token" }) }));
    const blocked = await fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl,
      request: { runId: RUN_ID, generation: 1, ticket: "forged-ticket" } });
    expect(blocked).toEqual({ status: "unavailable", retryable: false, errorCode: "document-ticket-invalid" });
    mocks.hasClinicalProcessorApprovals.mockResolvedValue(false);
    const withdrawn = await fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl,
      request: { runId: RUN_ID, generation: 1, ticket: descriptor.ticket } });
    expect(withdrawn).toMatchObject({ status: "unavailable", errorCode: "processor-admission-blocked" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: "interrupted stream", subject: undefined, attachment: {}, binary: {}, valid: false, binaryFetched: false },
    { label: "absent subject", subject: undefined, attachment: {}, binary: {}, valid: true, binaryFetched: true },
    { label: "matching relative subject", subject: { reference: "Patient/patient-1" }, attachment: {}, binary: {}, valid: true, binaryFetched: true },
    { label: "matching absolute subject", subject: { reference: "https://fhir.example.test/FHIR/R4/Patient/patient-1" }, attachment: {}, binary: {}, valid: true, binaryFetched: true },
    { label: "wrong patient", subject: { reference: "Patient/other" }, attachment: {}, binary: {}, valid: false, binaryFetched: false },
    { label: "foreign patient base", subject: { reference: "https://outside.example.test/FHIR/R4/Patient/patient-1" }, attachment: {}, binary: {}, valid: false, binaryFetched: false },
    { label: "unresolved explicit subject", subject: { display: "unresolved patient" }, attachment: {}, binary: {}, valid: false, binaryFetched: false },
    { label: "null subject", subject: null, attachment: {}, binary: {}, valid: false, binaryFetched: false },
    { label: "changed MIME", subject: undefined, attachment: {}, binary: { contentType: "application/pdf" }, valid: false, binaryFetched: true },
    { label: "changed size", subject: undefined, attachment: { size: 1 }, binary: {}, valid: false, binaryFetched: true },
    { label: "changed hash", subject: undefined, attachment: { hash: createHash("sha1").update("other").digest("base64") }, binary: {}, valid: false, binaryFetched: true },
    { label: "malformed size", subject: undefined, attachment: { size: "13" }, binary: {}, valid: false, binaryFetched: false },
    { label: "oversized declaration", subject: undefined, attachment: { size: 21 * 1024 * 1024 }, binary: {}, valid: false, binaryFetched: false },
  ])("validates Media patient and Binary integrity through the attested retrieval path: $label", async ({ label, subject, attachment, binary, valid, binaryFetched }) => {
    const harness = createHarness(["DiagnosticReport"]);
    harness.state.run.grantedScopesJson = ["patient/DiagnosticReport.read", "patient/Media.read", "patient/Binary.read"];
    const bytes = Buffer.from("Clinical note");
    const parent = { resourceType: "DiagnosticReport", id: "report-media", status: "final",
      meta: { lastUpdated: "2026-09-10T12:00:00Z" }, subject: { reference: "Patient/patient-1" },
      media: [{ link: { reference: "Media/study-1" } }] };
    const fetchImpl = vi.fn(async (url: URL | RequestInfo) => {
      if (String(url).includes("/Binary/")) return fhirResponse({ resourceType: "Binary", id: "document-1",
        contentType: "text/plain", data: bytes.toString("base64"), ...binary });
      if (String(url).includes("/Media/") && label === "interrupted stream") {
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          controller.error(new TypeError("connection interrupted"));
        } }), { headers: { "Content-Type": "application/fhir+json" } });
      }
      if (String(url).includes("/Media/")) return fhirResponse({ resourceType: "Media", id: "study-1",
        ...(subject === undefined ? {} : { subject }), content: { url: "Binary/document-1", contentType: "text/plain",
          size: bytes.length, hash: createHash("sha1").update(bytes).digest("base64"), ...attachment } });
      return fhirResponse({ resourceType: "Bundle", entry: [{ resource: parent }] });
    });
    const slice = buildEpicBetaRetrievalPlan({ frozenAt: new Date("2026-07-10T12:00:00Z"),
      pageCount: EPIC_BETA_FHIR_PAGE_COUNT, resourceTypes: ["DiagnosticReport"] }).slices[0]!;
    const page = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: {
      cursor: null, generation: 1, requestId: "media-page", resourceType: "DiagnosticReport", runId: RUN_ID,
      retrievalProtocol: "query-slices-v2", queryScopeId: slice.queryScopeId, queryFingerprint: slice.queryFingerprint, sliceId: slice.sliceId,
    } });
    if (page.status !== "page" || !page.documents?.[0]?.ticket) throw new Error("Expected an attested Media ticket.");
    const result = await fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl,
      request: { runId: RUN_ID, generation: 1, ticket: page.documents[0].ticket } });
    expect(result).toEqual(valid
      ? { status: "document", contentBase64: bytes.toString("base64"), mediaType: "text/plain", byteLength: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex") }
      : { status: "unavailable", errorCode: label === "interrupted stream" ? "provider-temporarily-unavailable" : "document-response-invalid",
        retryable: label === "interrupted stream" });
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes("/Binary/"))).toHaveLength(binaryFetched ? 1 : 0);
    expect(harness.state.run.pageCount).toBe(1);
  });

  it.each([
    [new ContractValidationError("Invalid ticket."), "document-ticket-invalid", false],
    [new DOMException("Invalid ticket.", "OperationError"), "document-ticket-invalid", false],
    [new TypeError("Invalid ticket."), "document-ticket-invalid", false],
    [new Error("Invalid ticket."), "document-ticket-temporarily-unavailable", true],
  ])("classifies ticket failures by meaning", async (error, errorCode, retryable) => {
    const harness = createHarness(["DocumentReference"]);
    harness.state.run.grantedScopesJson = ["patient/DocumentReference.read", "patient/Binary.read"];
    mocks.openClinicalDocumentTicket.mockRejectedValueOnce(error);
    await expect(fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl: vi.fn(),
      request: { runId: RUN_ID, generation: 1, ticket: "opaque-ticket" } })).resolves.toEqual({ status: "unavailable", errorCode, retryable });
  });

  it("retains document recovery through a transient key service failure", async () => {
    const harness = createHarness(["DocumentReference"]);
    harness.state.run.grantedScopesJson = ["patient/DocumentReference.read", "patient/Binary.read"];
    mocks.openClinicalDocumentTicket.mockRejectedValue(new Error("Temporary key service failure."));
    const fetchImpl = vi.fn();
    await expect(fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl,
      request: { runId: RUN_ID, generation: 1, ticket: "opaque-ticket" } })).resolves.toEqual({
      status: "unavailable", retryable: true, errorCode: "document-ticket-temporarily-unavailable",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not request linked documents without the separate Binary grant", async () => {
    createHarness(["DocumentReference"]);
    const fetchImpl = vi.fn();
    await expect(fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl,
      request: { runId: RUN_ID, generation: 1, ticket: "opaque-ticket" } })).resolves.toEqual({
      status: "unavailable", retryable: false, errorCode: "document-scope-unavailable",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("imports real Web pagination through the transport and vault snapshot planner", async () => {
    createHarness(["Observation"]);
    const descriptor = await readClinicalRetrievalRun({ memberId: MEMBER_ID, generation: 1, runId: RUN_ID });
    if (descriptor.status !== "ready") throw new Error("Expected a runnable descriptor.");
    const nextUrl = "https://fhir.example.test/FHIR/R4/Observation?category=laboratory&patient=patient-1&page=2";
    const lab = (id: string) => ({
      resourceType: "Observation", id, status: "final", meta: { lastUpdated: "2026-07-01T12:00:00.000Z" },
      subject: { reference: "Patient/patient-1" }, effectiveDateTime: "2026-07-01T12:00:00.000Z",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "laboratory" }] }],
      code: { coding: [{ system: "http://loinc.org", code: "4548-4", display: "Hemoglobin A1c" }] },
      valueQuantity: { value: 5.4, unit: "%", code: "%", system: "http://unitsofmeasure.org" },
    });
    const fetchImpl = vi.fn(async (url: URL | RequestInfo) => {
      const pageUrl = new URL(String(url));
      const labs = pageUrl.searchParams.get("category") === "laboratory";
      const second = pageUrl.searchParams.get("page") === "2";
      return fhirResponse({ resourceType: "Bundle", type: "searchset", entry: labs ? [{ resource: lab(second ? "lab-2" : "lab-1") }] : [],
        ...(labs && !second ? { link: [{ relation: "next", url: nextUrl }] } : {}) });
    });
    const pages: ClinicalFhirSnapshotPage[] = [];
    for (const slice of descriptor.run.retrievalSlices) {
      let cursor: string | null = null;
      do {
        const raw = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl,
          request: parseHostedClinicalRecordsFetchPageRequest({ queryFingerprint: slice.queryFingerprint, queryScopeId: slice.queryScopeId, sliceId: slice.sliceId, resourceType: slice.resourceType, retrievalProtocol: "query-slices-v2", generation: 1, runId: RUN_ID, requestId: `page-${pages.length}`, cursor }) });
        const page = parseHostedClinicalRecordsFetchPageResponse(JSON.parse(JSON.stringify(raw)));
        if (page.status !== "page") throw new Error(`Expected page: ${page.errorCode}`);
        expect(page).not.toHaveProperty("nextPageUrlHash");
        pages.push({ content: page.body, resourceType: slice.resourceType, queryScopeId: slice.queryScopeId, sliceId: slice.sliceId,
          ...(page.pageUrlHash ? { pageUrlHash: page.pageUrlHash } : {}) });
        cursor = page.nextCursor;
      } while (cursor);
    }
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "clinical-web-snapshot-"));
    try {
      await initializeVault({ vaultRoot, timezone: "UTC" });
      const result = await importClinicalFhirSnapshot({ ...descriptor.run, pages, vaultRoot,
        completedRetrievalSlices: descriptor.run.retrievalSlices.map(({ queryScopeId, sliceId }) => ({ queryScopeId, sliceId })) });
      expect(result.canonical.createdCount).toBe(2);
      expect(result.labResultCount).toBe(2);
    } finally {
      await rm(vaultRoot, { recursive: true, force: true });
    }
  });

  it.each([true, false])("freezes original-token eligibility with the retrieval plan (%s)", async original => {
    const harness = createHarness(["Observation"]);
    if (original) harness.state.run.retrievalPlanJson = { ...Object(harness.state.run.retrievalPlanJson), evidenceRepresentation: "original-json-v1" };
    const text = '  {"resourceType":"Bundle","entry":[{"resource":{"resourceType":"Observation","id":"token-test","valueInteger":9007199254740993}}]} ';
    const result = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl: async () => new Response(text, { headers: { "Content-Type": "application/fhir+json" } }),
      request: queryObservationPageRequest("synthetic-representation") });
    expect(result.status).toBe("page");
    expect(result.status === "page" && result.body === (original ? text : JSON.stringify(JSON.parse(text)))).toBe(true);
  });

  it("charges padded UTF-8 provider bytes on every replay while counting one served page", async () => {
    const harness = createHarness(["Observation"]);
    const body = '  {"resourceType":"Bundle","type":"searchset","entry":[],"text":{"status":"generated","div":"漢"}}  ';
    const fetchImpl = vi.fn(async () => new Response(body, { headers: { "Content-Type": "application/fhir+json" } }));
    for (const requestId of ["padded-first", "padded-replay"]) {
      await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: queryObservationPageRequest(requestId) })).resolves.toMatchObject({ status: "page" });
    }
    expect(harness.state.run.egressBytes).toBe(2 * Buffer.byteLength(body, "utf8"));
    expect(harness.state.run.pageCount).toBe(1);
  });

  it.each(["processor-admission-blocked", "member-processing-inactive"])("closes the run before egress if consent changes at claim (%s)", async errorCode => {
    const harness = createHarness(["Observation"]);
    harness.state.run.connection.requiresProcessorApprovals = true;
    mocks.hasClinicalProcessorApprovals.mockResolvedValue(true);
    harness.hooks.afterRequestUpsert = async () => {
      if (errorCode === "processor-admission-blocked") mocks.hasClinicalProcessorApprovals.mockResolvedValue(false);
      else mocks.readClinicalTransportAccess.mockResolvedValue(false);
    };
    const fetchImpl = vi.fn();
    await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: queryObservationPageRequest("revoked") }))
      .resolves.toMatchObject({ status: "unavailable", errorCode, retryable: false });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.state.run.providerRequestCount).toBe(0);
    expect(harness.state.run).toMatchObject({ status: "failed", lastErrorCode: errorCode, completedAt: expect.any(Date) });
  });

  it("finalizes saved counts after authorization ends without reactivating access", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    harness.state.run.status = "needs_reauth";
    harness.state.run.connection.status = "needs_reauth";
    harness.state.run.completedAt = new Date();
    harness.state.run.pageCount = 2;
    const request = { ...outcomeIdentity(), generation: 1, runId: RUN_ID, status: "partial" as const,
      errorCode: "authorization-required", counts: { ...outcomeCounts(), createdCount: 1, fetchedPageCount: 1 } };
    await recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request });
    await recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request });
    expect(harness.state.run.outcomeCountsJson).toMatchObject({ createdCount: 1 });
    expect(harness.state.run.connection.status).toBe("needs_reauth");
    await expect(recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request: { ...request, counts: { ...request.counts, createdCount: 2 } } }))
      .rejects.toMatchObject({ code: "CLINICAL_RECORD_OUTCOME_CONFLICT" });
  });

  it("commits a failure for an overcount and accepts lower partial counts on a separate run", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    harness.state.run.pageCount = 2;
    const request = { ...outcomeIdentity(), generation: 1, runId: RUN_ID, status: "partial" as const,
      counts: { ...outcomeCounts(), fetchedPageCount: 3 } };
    await expect(recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request })).rejects.toMatchObject({ code: "CLINICAL_RECORD_OUTCOME_COUNT_MISMATCH" });
    expect(harness.state.run).toMatchObject({ status: "failed", lastErrorCode: "outcome-count-mismatch", completedAt: expect.any(Date), outcomeCountsJson: null });
    const valid = createHarness(["Patient", "Observation"]);
    valid.state.run.pageCount = 2;
    await recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request: { ...request, counts: { ...request.counts, fetchedPageCount: 1 } } });
    expect(valid.state.run.status).toBe("partial");
    expect(harness.state.run.connection.accessTokenEncrypted).toBeNull();
  });

  it("derives the canonical manifest patient hash from decrypted context in memory", async () => {
    createHarness(["Patient", "Observation"]);

    const result = await readClinicalRetrievalRun({
      generation: 1,
      memberId: MEMBER_ID,
      runId: RUN_ID,
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("Expected a ready Clinical Records run.");
    expect(result.run.patientIdHash).toBe(hashClinicalFhirPatientId("patient-1"));
  });



  it.each([
    ["credentials-unavailable", "needs_reauth"], ["patient-context-unavailable", "needs_reauth"],
    ["run-configuration-invalid", "failed"], ["run-status-invalid", "failed"],
    ["member-processing-inactive", "failed"], ["authorization-required", "needs_reauth"],
    ["run-not-found", null], ["run-generation-stale", null], ["run-already-terminal", null], ["connection-inactive", null],
  ] as const)("classifies descriptor read %s and applies its lifecycle decision", async (code, terminal) => {
    const h = createHarness(["Observation"]);
    const { run } = h.state;
    const pointer = { memberId: MEMBER_ID, generation: 1, runId: RUN_ID };
    switch (code) {
      case "credentials-unavailable": run.connection.accessTokenEncrypted = null; break;
      case "patient-context-unavailable": mocks.openClinicalConnectionSecret.mockResolvedValue("invalid context"); break;
      case "run-configuration-invalid": run.retrievalPlanJson = { schemaVersion: "murph.clinical-retrieval-plan.v1", slices: [] }; break;
      case "run-status-invalid": run.status = "invalid"; break;
      case "member-processing-inactive": mocks.readClinicalTransportAccess.mockResolvedValue(false); break;
      case "authorization-required": run.connection.status = "needs_reauth"; break;
      case "run-not-found": pointer.runId = "missing-run"; break;
      case "run-generation-stale": run.connection.retrievalGeneration++; break;
      case "run-already-terminal": run.status = "complete"; run.completedAt = new Date(); break;
      case "connection-inactive": run.connection.status = "disconnected"; break;
    }
    const before = structuredClone(run);
    await expect(readClinicalRetrievalRun(pointer)).resolves.toEqual({ status: "unavailable", errorCode: code, retryable: false });
    if (terminal) {
      expect(run).toMatchObject({ status: terminal, completedAt: expect.any(Date), outcomeCountsJson: null, lastErrorCode: code });
      expect(run.connection.status).toBe(terminal === "needs_reauth" ? "needs_reauth" : "error");
      const ended = structuredClone(run);
      await readClinicalRetrievalRun(pointer);
      expect(run).toEqual(ended);
    } else expect(run).toEqual(before);
  });

  it("accepts both pages, a bound cursor, the document and the outcome under the pinned protocol", async () => {
    const { state } = createHarness(["DocumentReference"]);
    const retrievalProtocol = "query-slices-receipts-v3";
    state.run.retrievalProtocol = retrievalProtocol;
    state.run.grantedScopesJson = ["patient/DocumentReference.read", "patient/Binary.read"];
    const secrets = await vi.importActual<typeof import("@/src/lib/clinical-records/secrets")>("@/src/lib/clinical-records/secrets");
    mocks.sealClinicalPageCursor.mockImplementation(secrets.sealClinicalPageCursor);
    mocks.openClinicalPageCursor.mockImplementation(secrets.openClinicalPageCursor);
    mocks.sealClinicalDocumentTicket.mockImplementation(secrets.sealClinicalDocumentTicket);
    mocks.openClinicalDocumentTicket.mockImplementation(secrets.openClinicalDocumentTicket);
    const pointer = { memberId: MEMBER_ID, runId: RUN_ID, generation: 1 };
    const descriptor = await readClinicalRetrievalRun(pointer);
    if (descriptor.status !== "ready") throw new Error("Expected a runnable synthetic import.");
    const { queryFingerprint, queryScopeId, sliceId } = descriptor.run.retrievalSlices[0]!;
    const request = { runId: RUN_ID, generation: 1, retrievalProtocol, resourceType: "DocumentReference",
      queryFingerprint, queryScopeId, sliceId } as const;
    const content = Buffer.from("Synthetic attachment");
    const parent = { resourceType: "DocumentReference", id: "synthetic-note", status: "current",
      subject: { reference: "Patient/patient-1" }, content: [{ attachment: {
        url: "Binary/synthetic-document", contentType: "text/plain", size: content.length,
      } }] };
    const fetchImpl = vi.fn(async (url: URL | RequestInfo) => {
      const next = new URL(String(url));
      if (next.pathname.includes("/Binary/")) return fhirResponse({
        resourceType: "Binary", id: "synthetic-document", contentType: "text/plain", data: content.toString("base64"),
      });
      if (next.searchParams.has("page")) return fhirResponse({ resourceType: "Bundle", entry: [] });
      next.searchParams.set("page", "2");
      return fhirResponse({ resourceType: "Bundle", entry: [{ resource: parent }], link: [{ relation: "next", url: next.href }] });
    });
    const page = (requestId: string, cursor: string | null) => fetchClinicalRetrievalPage({
      memberId: MEMBER_ID, fetchImpl, request: { ...request, requestId, cursor },
    });
    const first = await page("synthetic-first", null);
    if (first.status !== "page" || !first.nextCursor || !first.documents?.[0]?.ticket) throw new Error("Expected a cursor and ticket.");
    await expect(secrets.openClinicalPageCursor({ ...pointer, ...request, retrievalProtocol: "query-slices-v2",
      value: first.nextCursor })).rejects.toThrow();
    expect(await page("synthetic-next", first.nextCursor)).toMatchObject({ status: "page", nextCursor: null });
    expect(await fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl, request: {
      runId: RUN_ID, generation: 1, retrievalProtocol, ticket: first.documents[0].ticket,
    } })).toMatchObject({ status: "document", contentBase64: content.toString("base64") });
    await recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request: {
      runId: RUN_ID, generation: 1, retrievalProtocol, status: "completed",
      retrievalSlices: descriptor.run.retrievalSlices.map(({ queryScopeId, sliceId }) => ({ queryScopeId, sliceId })),
      counts: { ...outcomeCounts(), fetchedPageCount: 2, fetchedResourceFamilyCount: 1 },
    } });
    expect(state.run).toMatchObject({ status: "complete", pageCount: 2 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("refuses a legacy runner on every read and outcome of a receipt-required run", async () => {
    const { state } = createHarness(["Observation"]);
    state.run.retrievalProtocol = "query-slices-receipts-v3";
    const pointer = { memberId: MEMBER_ID, generation: 1, runId: RUN_ID };
    expect(await readClinicalRetrievalRun(pointer)).toMatchObject({
      status: "ready", run: { retrievalProtocol: "query-slices-receipts-v3" },
    });
    const before = structuredClone(state.run);
    const refused = { status: "unavailable", errorCode: "retrieval-protocol-mismatch", retryable: true };
    const fetchImpl = vi.fn();
    for (const cursor of [null, "synthetic-restored-cursor"]) {
      expect(await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl,
        request: queryObservationPageRequest("synthetic-page", { cursor }) })).toEqual(refused);
    }
    expect(await fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl,
      request: { generation: 1, runId: RUN_ID, ticket: "synthetic-ticket" } })).toEqual(refused);
    await expect(recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request: {
      ...outcomeIdentity(), generation: 1, runId: RUN_ID, status: "completed", counts: outcomeCounts(),
    } })).rejects.toMatchObject({ httpStatus: 409 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(state.run).toEqual(before);
  });

  it.each(["protocol", "schema"])("retries descriptor and receipt on an unknown %s without changing the run", async kind => {
    const { state } = createHarness(["Observation"]);
    if (kind === "protocol") state.run.retrievalProtocol = "future-protocol";
    else state.run.retrievalPlanJson = { schemaVersion: "murph.clinical-retrieval-plan.v2" };
    const before = structuredClone(state.run);
    const pointer = { memberId: MEMBER_ID, generation: 1, runId: RUN_ID };
    expect(await readClinicalRetrievalRun(pointer)).toEqual({ status: "unavailable", errorCode: "run-format-unsupported", retryable: true });
    await expect(recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request: {
      ...outcomeIdentity(), generation: 1, runId: RUN_ID, status: "completed", counts: outcomeCounts(),
    } })).rejects.toMatchObject({ retryable: true, httpStatus: 503 });
    expect(state.run).toEqual(before);
  });

  it.each(["tokenVersion", "retrievalGeneration"] as const)("retries a patient-context failure when only %s advances", async fence => {
    const h = createHarness(["Observation"]);
    const expected = structuredClone(h.state.run);
    expected.connection[fence]++;
    mocks.openClinicalConnectionSecret.mockImplementationOnce(async () => {
      h.state.run.connection[fence]++;
      return null;
    });
    const pointer = { memberId: MEMBER_ID, generation: 1, runId: RUN_ID };
    expect(await readClinicalRetrievalRun(pointer)).toEqual({ status: "unavailable", errorCode: "credentials-updated-retry", retryable: true });
    expect(h.state.run).toEqual(expected);
  });

  it("does not close a run when member access returns before the locked reread", async () => {
    const h = createHarness(["Observation"]);
    mocks.readClinicalTransportAccess.mockResolvedValueOnce(false).mockResolvedValue(true);
    expect(await readClinicalRetrievalRun({ memberId: MEMBER_ID, generation: 1, runId: RUN_ID })).toMatchObject({ status: "ready" });
    expect(h.state.run).toMatchObject({ completedAt: null, status: "queued" });
  });

  it("emits and executes the query-aware beta wire for newly pinned runs", async () => {
    const harness = createHarness(["Observation"], "query-slices-v2");
    const queryFingerprint = sha256Hex(
      "epic-fhir-r4:Observation:search:patient:category=laboratory:_count=100:v1",
    );
    const readResult = await readClinicalRetrievalRun({
      generation: 1,
      memberId: MEMBER_ID,
      runId: RUN_ID,
    });
    expect(readResult).toMatchObject({
      run: {
        retrievalProtocol: "query-slices-v2",
        retrievalSlices: expect.arrayContaining([{
          coverage: "whole-family",
          queryFingerprint,
          queryScopeId: "laboratory-observations",
          resourceType: "Observation",
          sliceId: "whole",
        }]),
      },
      status: "ready",
    });
    if (readResult.status !== "ready" || !("retrievalSlices" in readResult.run)) {
      throw new TypeError("Expected a query-aware retrieval descriptor.");
    }
    expect(readResult.run.retrievalSlices).toHaveLength(6);
    const fetchImpl = vi.fn().mockResolvedValue(fhirResponse({
      entry: [],
      resourceType: "Bundle",
      type: "searchset",
    }));
    const result = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: {
        cursor: null,
        generation: 1,
        queryFingerprint,
        queryScopeId: "laboratory-observations",
        requestId: "request_query_protocol",
        resourceType: "Observation",
        retrievalProtocol: "query-slices-v2",
        runId: RUN_ID,
        sliceId: "whole",
      },
    });

    expect(result).toMatchObject({ status: "page" });
    expect(harness.state.run.providerRequestCount).toBe(1);
    expect([...harness.state.requests.values()][0]).toMatchObject({
      queryScopeId: "laboratory-observations",
      sliceId: "whole",
    });
  });


  it("seals continuation cursors to query scope, fingerprint, resource type, and slice", async () => {
    const harness = createHarness(["Observation"], "query-slices-v2");
    const nextUrl =
      "https://fhir.example.test/FHIR/R4/Observation?patient=patient-1&category=laboratory&_count=100&page=2";
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(fhirResponse({
        entry: [],
        link: [{ relation: "next", url: nextUrl }],
        resourceType: "Bundle",
        type: "searchset",
      }))
      .mockResolvedValueOnce(fhirResponse({
        entry: [],
        resourceType: "Bundle",
        type: "searchset",
      }));

    const first = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: queryObservationPageRequest("request_query_root"),
    });
    if (first.status !== "page" || !first.nextCursor) {
      throw new Error("Expected a query-aware continuation cursor.");
    }
    expect(JSON.parse(harness.cursorPlaintexts.get(first.nextCursor) ?? "null")).toEqual({
      queryFingerprint: queryObservationFingerprint(),
      queryScopeId: "laboratory-observations",
      resourceType: "Observation",
      schema: "murph.clinical-page-cursor.v3",
      sliceId: "whole",
      url: nextUrl,
    });
    expect(mocks.sealClinicalPageCursor).toHaveBeenCalledWith(expect.objectContaining({
      queryFingerprint: queryObservationFingerprint(),
      queryScopeId: "laboratory-observations",
      retrievalProtocol: "query-slices-v2",
      sliceId: "whole",
    }));

    await expect(fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: queryObservationPageRequest("request_query_next", {
        cursor: first.nextCursor,
      }),
    })).resolves.toMatchObject({
      nextCursor: null,
      pageUrlHash: hashClinicalFhirPageUrl(nextUrl),
      status: "page",
    });
  });

  it.each([
    {
      label: "scope/type mismatch",
      patch: { resourceType: "DiagnosticReport" as const },
    },
    {
      label: "query fingerprint mismatch",
      patch: { queryFingerprint: "b".repeat(64) },
    },
    {
      label: "unknown slice",
      patch: { sliceId: "other-window" },
    },
  ])("rejects query-aware $label before provider egress", async ({ patch }) => {
    const harness = createHarness(["Observation"], "query-slices-v2");
    const fetchImpl = vi.fn();

    await expect(fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: {
        ...queryObservationPageRequest("request_query_mismatch"),
        ...patch,
      },
    })).resolves.toEqual({
      errorCode: "retrieval-identity-mismatch",
      retryable: false,
      status: "unavailable",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.state.requests.size).toBe(0);
  });

  it.each([
    ["query scope", { queryScopeId: "vital-sign-observations" }],
    ["slice", { sliceId: "2025-h1" }],
  ] as const)("rejects a cursor swapped across %s identity", async (_label, cursorPatch) => {
    const harness = createHarness(["Observation"], "query-slices-v2");
    const nextUrl =
      "https://fhir.example.test/FHIR/R4/Observation?patient=patient-1&category=laboratory&_count=100&page=2";
    harness.cursorPlaintexts.set("swapped-cursor", JSON.stringify({
      queryFingerprint: queryObservationFingerprint(),
      queryScopeId: "laboratory-observations",
      resourceType: "Observation",
      schema: "murph.clinical-page-cursor.v3",
      sliceId: "whole",
      url: nextUrl,
      ...cursorPatch,
    }));
    const fetchImpl = vi.fn();

    await expect(fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: queryObservationPageRequest("request_swapped_cursor", {
        cursor: "swapped-cursor",
      }),
    })).resolves.toEqual({
      errorCode: "page-cursor-invalid",
      retryable: false,
      status: "unavailable",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("lets transient patient-context decryption failures remain retryable", async () => {
    createHarness(["Patient", "Observation"]);
    mocks.openClinicalConnectionSecret.mockRejectedValueOnce(
      new Error("Transient secure-box failure."),
    );

    await expect(readClinicalRetrievalRun({
      generation: 1,
      memberId: MEMBER_ID,
      runId: RUN_ID,
    })).rejects.toThrow("Transient secure-box failure.");
  });

  it("lets transient cursor decryption failures remain retryable", async () => {
    createHarness(["Patient", "Observation"]);
    mocks.openClinicalPageCursor.mockRejectedValueOnce(
      new Error("Transient cursor decryption failure."),
    );
    const fetchImpl = vi.fn();

    await expect(fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({
        cursor: "encrypted-cursor",
        requestId: "request_transient_cursor",
        resourceType: "Observation",
      }),
    })).rejects.toThrow("Transient cursor decryption failure.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([new ContractValidationError("Invalid page."), new TypeError("Invalid page.")])(
    "preserves native and contract page failure handling: %s", async error => {
      createHarness(["Observation"]);
      mocks.sealClinicalPageCursor.mockRejectedValueOnce(error);
      await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID,
        fetchImpl: vi.fn().mockResolvedValue(fhirResponse({ resourceType: "Bundle", entry: [],
          link: [{ relation: "next", url: "https://fhir.example.test/FHIR/R4/Observation?page=2" }] })),
        request: pageRequest({ requestId: "invalid-page", resourceType: "Observation" }),
      })).resolves.toEqual({ status: "unavailable", errorCode: "provider-response-invalid", retryable: false });
    },
  );

  it.each([new ContractValidationError("Invalid metadata."), new TypeError("Invalid metadata.")])(
    "translates native and contract sanitizer failures: %s", async error => {
      createHarness(["Observation"]);
      const response = fhirResponse({ resourceType: "Bundle", entry: [] });
      const get = vi.spyOn(response.headers, "get").mockImplementation(() => { throw error; });
      const translate = vi.spyOn(clinicalErrors, "clinicalRecordsError");
      try {
        await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID,
          fetchImpl: vi.fn().mockResolvedValue(response),
          request: pageRequest({ requestId: "invalid-metadata", resourceType: "Observation" }),
        })).resolves.toEqual({ status: "unavailable", errorCode: "provider-response-invalid", retryable: false });
        expect(translate).toHaveBeenCalledWith(expect.objectContaining({
          cause: error, code: "CLINICAL_RECORD_FHIR_RESPONSE_INVALID", httpStatus: 502,
        }));
      } finally { get.mockRestore(); translate.mockRestore(); }
    },
  );

  it.each([new ContractValidationError("Invalid document."), new TypeError("Invalid document."), new SyntaxError("Invalid document.")])(
    "preserves native and contract document failure handling: %s", async error => {
      const harness = createHarness(["DocumentReference"]);
      harness.state.run.grantedScopesJson = ["patient/DocumentReference.read", "patient/Binary.read"];
      const fetchImpl = vi.fn().mockResolvedValue(fhirResponse({ resourceType: "Bundle", entry: [{ resource: {
        resourceType: "DocumentReference", id: "note-1", status: "current",
        meta: { lastUpdated: "2026-09-10T12:00:00Z" }, subject: { reference: "Patient/patient-1" },
        content: [{ attachment: { url: "Binary/document-1", contentType: "text/plain", size: 13 } }],
      } }] }));
      const page = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl,
        request: pageRequest({ requestId: "document-page", resourceType: "DocumentReference" }) });
      if (page.status !== "page" || !page.documents?.[0]?.ticket) throw new Error("Expected document ticket.");
      const read = vi.spyOn(clinicalDocuments, "readClinicalDocumentResponse").mockRejectedValueOnce(error);
      try {
        await expect(fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl,
          request: { runId: RUN_ID, generation: 1, ticket: page.documents[0].ticket },
        })).resolves.toEqual({ status: "unavailable", errorCode: "document-response-invalid", retryable: false });
        expect(read).toHaveBeenCalledOnce();
      } finally { read.mockRestore(); }
    },
  );

  it("lets transient cursor encryption failures remain retryable", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    mocks.sealClinicalPageCursor.mockRejectedValueOnce(
      new Error("Transient cursor encryption failure."),
    );

    await expect(fetchClinicalRetrievalPage({
      fetchImpl: vi.fn().mockResolvedValue(fhirResponse({
        entry: [],
        link: [{
          relation: "next",
          url: "https://fhir.example.test/FHIR/R4/Observation?page=2",
        }],
        resourceType: "Bundle",
        type: "searchset",
      })),
      memberId: MEMBER_ID,
      request: pageRequest({
        requestId: "request_transient_cursor_seal",
        resourceType: "Observation",
      }),
    })).rejects.toThrow("Transient cursor encryption failure.");
    expect(harness.state.run.pageCount).toBe(0);
  });

  it("does not follow provider redirects outside the pinned FHIR request", async () => {
    const harness = createHarness(["Observation"], "query-slices-v2");
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, {
      headers: { location: "https://foreign.example.test/FHIR/R4/Observation" },
      status: 302,
    }));

    await expect(fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: queryObservationPageRequest("request_redirect_escape"),
    })).resolves.toEqual({
      errorCode: "provider-response-invalid",
      retryable: false,
      status: "unavailable",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(harness.state.run.pageCount).toBe(0);
  });

  it("preserves an Epic Bundle next link and returns a hash only for the continuation page", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    const nextUrl = "https://fhir.example.test/FHIR/R4/Observation?_count=100&patient=patient-1&page=2";
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(fhirResponse({
        entry: [{ resource: { id: "obs-1", resourceType: "Observation", status: "final" } }],
        link: [{ relation: "next", url: nextUrl }],
        resourceType: "Bundle",
        type: "searchset",
      }))
      .mockResolvedValueOnce(fhirResponse({
        entry: [{ resource: { id: "obs-2", resourceType: "Observation", status: "final" } }],
        resourceType: "Bundle",
        type: "searchset",
      }));

    const first = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_1", resourceType: "Observation" }),
    });

    expect(first.status).toBe("page");
    if (first.status !== "page") throw new Error("Expected first retrieval page.");
    expect("pageUrlHash" in first).toBe(false);
    expect(first.nextCursor).not.toBeNull();
    expect(JSON.parse(first.body)).toMatchObject({
      link: [{ relation: "next", url: nextUrl }],
      resourceType: "Bundle",
    });

    const firstStart = harness.state.run.startedAt;
    expect(firstStart).toBeInstanceOf(Date);
    const second = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({
        cursor: first.nextCursor,
        requestId: "request_2",
        resourceType: "Observation",
      }),
    });

    expect(second.status).toBe("page");
    if (second.status !== "page") throw new Error("Expected continuation retrieval page.");
    expect(harness.state.run.startedAt).toBe(firstStart);
    expect(second.pageUrlHash).toBe(sha256Hex(nextUrl));
    expect(second.nextCursor).toBeNull();
    expect(harness.state.run.pageCount).toBe(2);
  });

  it("uses the exact validated provider next-link text as pagination provenance", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    const exactNextUrl =
      "https://FHIR.EXAMPLE.TEST:443/FHIR/R4/Observation?_count=100&patient=patient-1&page=2";
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(fhirResponse({
        entry: [{ resource: { id: "obs-exact-1", resourceType: "Observation", status: "final" } }],
        link: [{ relation: "next", url: exactNextUrl }],
        resourceType: "Bundle",
        type: "searchset",
      }))
      .mockResolvedValueOnce(fhirResponse({
        entry: [{ resource: { id: "obs-exact-2", resourceType: "Observation", status: "final" } }],
        resourceType: "Bundle",
        type: "searchset",
      }));

    const first = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_exact_1", resourceType: "Observation" }),
    });
    expect(first.status).toBe("page");
    if (first.status !== "page" || !first.nextCursor) {
      throw new Error("Expected an exact-link continuation cursor.");
    }
    expect(JSON.parse(harness.cursorPlaintexts.get(first.nextCursor) ?? "null")).toEqual({
      schema: "murph.clinical-page-cursor.v3",
      queryFingerprint: queryObservationFingerprint(),
      queryScopeId: "laboratory-observations",
      resourceType: "Observation",
      sliceId: "whole",
      url: exactNextUrl,
    });

    const second = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({
        cursor: first.nextCursor,
        requestId: "request_exact_2",
        resourceType: "Observation",
      }),
    });

    expect(second).toEqual(expect.objectContaining({
      pageUrlHash: hashClinicalFhirPageUrl(exactNextUrl),
      status: "page",
    }));
    expect(JSON.parse(first.body)).toMatchObject({
      link: [{ relation: "next", url: exactNextUrl }],
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      new URL(exactNextUrl),
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("deduplicates logical continuation pages across randomized cursor ciphertext", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    const nextUrl =
      "https://fhir.example.test/FHIR/R4/Observation?_count=100&patient=patient-1&page=2";
    const rootBody = {
      entry: [{ resource: { id: "obs-root", resourceType: "Observation", status: "final" } }],
      link: [{ relation: "next", url: nextUrl }],
      resourceType: "Bundle",
      type: "searchset",
    };
    const continuationBody = {
      entry: [{ resource: { id: "obs-next", resourceType: "Observation", status: "final" } }],
      resourceType: "Bundle",
      type: "searchset",
    };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(fhirResponse(rootBody))
      .mockResolvedValueOnce(fhirResponse(rootBody))
      .mockResolvedValueOnce(fhirResponse(continuationBody))
      .mockResolvedValueOnce(fhirResponse(continuationBody));

    const firstRoot = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_random_root_1", resourceType: "Observation" }),
    });
    const replayedRoot = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_random_root_2", resourceType: "Observation" }),
    });
    if (
      firstRoot.status !== "page"
      || replayedRoot.status !== "page"
      || !firstRoot.nextCursor
      || !replayedRoot.nextCursor
    ) {
      throw new Error("Expected two independently sealed continuation cursors.");
    }
    expect(replayedRoot.nextCursor).not.toBe(firstRoot.nextCursor);

    const firstContinuation = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({
        cursor: firstRoot.nextCursor,
        requestId: "request_random_next_1",
        resourceType: "Observation",
      }),
    });
    const replayedContinuation = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({
        cursor: replayedRoot.nextCursor,
        requestId: "request_random_next_2",
        resourceType: "Observation",
      }),
    });

    expect(firstContinuation).toEqual(expect.objectContaining({
      pageUrlHash: hashClinicalFhirPageUrl(nextUrl),
      status: "page",
    }));
    expect(replayedContinuation).toEqual(expect.objectContaining({
      pageUrlHash: hashClinicalFhirPageUrl(nextUrl),
      status: "page",
    }));
    expect(harness.state.run.pageCount).toBe(2);
    expect(harness.state.run.providerRequestCount).toBe(4);
  });

  it("returns a direct Patient read without exposing a root page URL hash", async () => {
    createHarness(["Patient"]);
    const fetchImpl = vi.fn().mockResolvedValue(fhirResponse({
      id: "patient-1",
      resourceType: "Patient",
    }));

    const result = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_patient", resourceType: "Patient" }),
    });

    expect(result.status).toBe("page");
    if (result.status !== "page") throw new Error("Expected Patient retrieval page.");
    expect("pageUrlHash" in result).toBe(false);
    expect(JSON.parse(result.body)).toEqual({ id: "patient-1", resourceType: "Patient" });
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("https://fhir.example.test/FHIR/R4/Patient/patient-1"),
      expect.objectContaining({ method: "GET", redirect: "manual" }),
    );
  });

  it.each([
    [
      "Observation",
      "https://fhir.example.test/FHIR/R4/Observation?patient=patient-1&category=laboratory&_count=100",
    ],
    [
      "DiagnosticReport",
      "https://fhir.example.test/FHIR/R4/DiagnosticReport?patient=patient-1&_count=100",
    ],
  ] as const)("uses the exact Epic beta root query for %s", async (resourceType, expectedUrl) => {
    const harness = createHarness(["Patient", resourceType]);
    harness.state.run.connection.accessTokenExpiresAt = new Date(Date.now() + 120_000);
    const fetchImpl = vi.fn().mockResolvedValue(fhirResponse({
      entry: [],
      resourceType: "Bundle",
      type: "searchset",
    }));

    const result = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({
        requestId: `request_${resourceType.toLowerCase()}`,
        resourceType,
      }),
    });

    expect(result.status).toBe("page");
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL(expectedUrl),
      expect.objectContaining({ method: "GET", redirect: "manual" }),
    );
  });

  it("executes an all-history query through the query-aware egress path", async () => {
    const harness = createHarness(["Observation"], "query-slices-v2");
    harness.state.run.connection.accessTokenExpiresAt = new Date(Date.now() + 120_000);
    const slice = buildEpicBetaRetrievalPlan({
      frozenAt: new Date("2026-07-10T15:00:00.000Z"),
      pageCount: EPIC_BETA_FHIR_PAGE_COUNT,
      resourceTypes: ["Observation"],
    }).slices.find((candidate) => candidate.queryScopeId === "observation-assessments");
    if (!slice || slice.coverage !== "whole-family") {
      throw new TypeError("Expected the assessment lifetime query slice.");
    }
    const fetchImpl = vi.fn().mockResolvedValue(fhirResponse({
      entry: [],
      resourceType: "Bundle",
      type: "searchset",
    }));

    await expect(fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: {
        cursor: null,
        generation: 1,
        queryFingerprint: slice.queryFingerprint,
        queryScopeId: slice.queryScopeId,
        requestId: "request_lifetime_assessment",
        resourceType: slice.resourceType,
        retrievalProtocol: "query-slices-v2",
        runId: RUN_ID,
        sliceId: slice.sliceId,
      },
    })).resolves.toMatchObject({ status: "page" });
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL(
        "https://fhir.example.test/FHIR/R4/Observation?patient=patient-1&category=survey&_count=100",
      ),
      expect.objectContaining({ method: "GET", redirect: "manual" }),
    );
  });

  it("rejects another member, run, or generation before opening patient context", async () => {
    createHarness(["Patient", "Observation"]);

    const results = await Promise.all([
      readClinicalRetrievalRun({
        generation: 1,
        memberId: "member_clinical_other",
        runId: RUN_ID,
      }),
      readClinicalRetrievalRun({
        generation: 1,
        memberId: MEMBER_ID,
        runId: "crr_run_other",
      }),
      readClinicalRetrievalRun({
        generation: 2,
        memberId: MEMBER_ID,
        runId: RUN_ID,
      }),
    ]);

    for (const result of results) {
      expect(result).toEqual({
        errorCode: "run-not-found",
        retryable: false,
        status: "unavailable",
      });
    }
    expect(mocks.openClinicalConnectionSecret).not.toHaveBeenCalled();
  });

  it("rejects a continuation that changes the resource-family path", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    harness.cursorPlaintexts.set("bad-cursor", JSON.stringify({
      schema: "murph.clinical-page-cursor.v2",
      url: "https://fhir.example.test/FHIR/R4/Condition?_count=100&patient=patient-1",
    }));
    const fetchImpl = vi.fn();

    const result = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({
        cursor: "bad-cursor",
        requestId: "request_bad_cursor",
        resourceType: "Observation",
      }),
    });

    expect(result).toEqual({
      errorCode: "page-cursor-invalid",
      retryable: false,
      status: "unavailable",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([" ", "\t", "\n"])(
    "rejects a continuation cursor with surrounding ASCII whitespace: %j",
    async (whitespace) => {
      const harness = createHarness(["Patient", "Observation"]);
      harness.cursorPlaintexts.set("spaced-cursor", JSON.stringify({
        schema: "murph.clinical-page-cursor.v2",
        url: `${whitespace}https://fhir.example.test/FHIR/R4/Observation?_count=100&patient=patient-1`,
      }));
      const fetchImpl = vi.fn();

      await expect(fetchClinicalRetrievalPage({
        fetchImpl,
        memberId: MEMBER_ID,
        request: pageRequest({
          cursor: "spaced-cursor",
          requestId: `request_spaced_cursor_${whitespace.charCodeAt(0)}`,
          resourceType: "Observation",
        }),
      })).resolves.toEqual({
        errorCode: "page-cursor-invalid",
        retryable: false,
        status: "unavailable",
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([
    "https://foreign.example.test/FHIR/R4/Observation?_count=100&patient=patient-1&page=2",
    "https://fhir.example.test/FHIR/R4/Observation%2FCondition?_count=100&patient=patient-1",
  ])("rejects a foreign or path-escaped provider next link: %s", async (nextUrl) => {
    const harness = createHarness(["Patient", "Observation"]);
    const fetchImpl = vi.fn().mockResolvedValue(fhirResponse({
      entry: [{ resource: { id: "obs-1", resourceType: "Observation", status: "final" } }],
      link: [{ relation: "next", url: nextUrl }],
      resourceType: "Bundle",
      type: "searchset",
    }));

    const result = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_escaped_next", resourceType: "Observation" }),
    });

    expect(result).toEqual({
      errorCode: "provider-response-invalid",
      retryable: false,
      status: "unavailable",
    });
    expect(mocks.sealClinicalPageCursor).not.toHaveBeenCalled();
    expect(harness.state.run.pageCount).toBe(0);
  });

  it.each([
    " https://fhir.example.test/FHIR/R4/Observation?_count=100&patient=patient-1&page=2",
    "https://fhir.example.test/FHIR/R4/Observation?_count=100&patient=patient-1&page=2 ",
  ])("rejects a provider next link with surrounding ASCII whitespace: %j", async (nextUrl) => {
    const harness = createHarness(["Patient", "Observation"]);
    const result = await fetchClinicalRetrievalPage({
      fetchImpl: vi.fn().mockResolvedValue(fhirResponse({
        entry: [],
        link: [{ relation: "next", url: nextUrl }],
        resourceType: "Bundle",
        type: "searchset",
      })),
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_spaced_next", resourceType: "Observation" }),
    });

    expect(result).toEqual({
      errorCode: "provider-response-invalid",
      retryable: false,
      status: "unavailable",
    });
    expect(mocks.sealClinicalPageCursor).not.toHaveBeenCalled();
    expect(harness.state.run.pageCount).toBe(0);
  });

  it("rejects a Bundle containing a resource outside the requested family", async () => {
    const harness = createHarness(["Patient", "Observation"]);

    const result = await fetchClinicalRetrievalPage({
      fetchImpl: vi.fn().mockResolvedValue(fhirResponse({
        entry: [{ resource: { id: "condition-1", resourceType: "Condition" } }],
        resourceType: "Bundle",
        type: "searchset",
      })),
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_wrong_family", resourceType: "Observation" }),
    });

    expect(result).toEqual({
      errorCode: "provider-response-invalid",
      retryable: false,
      status: "unavailable",
    });
    expect(harness.state.run.pageCount).toBe(0);
  });

  it("distinguishes a forbidden family from expired authorization", async () => {
    const forbidden = createHarness(["Patient", "Observation"]);
    const forbiddenResult = await fetchClinicalRetrievalPage({
      fetchImpl: vi.fn().mockResolvedValue(new Response(null, { status: 403 })),
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_forbidden", resourceType: "Observation" }),
    });
    expect(forbiddenResult).toEqual({
      errorCode: "family-unavailable",
      retryable: false,
      status: "unavailable",
    });
    expect(forbidden.state.run.connection.status).toBe("active");

    const unauthorized = createHarness(["Patient", "Observation"]);
    const unauthorizedResult = await fetchClinicalRetrievalPage({
      fetchImpl: vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_unauthorized", resourceType: "Observation" }),
    });
    expect(unauthorizedResult).toEqual({
      errorCode: "authorization-required",
      retryable: false,
      status: "unavailable",
    });
    expect(unauthorized.state.run.connection).toMatchObject({
      accessTokenEncrypted: null,
      patientIdEncrypted: null,
      status: "needs_reauth",
    });
    expect(unauthorized.state.run.status).toBe("needs_reauth");
    await expect(readClinicalRetrievalRun({
      generation: 1,
      memberId: MEMBER_ID,
      runId: RUN_ID,
    })).resolves.toEqual({
      errorCode: "authorization-required",
      retryable: false,
      status: "unavailable",
    });
  });

  it("cancels an oversized FHIR stream even when Content-Length is underreported", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    const streamed = oversizedFhirResponse([3 * 1_024 * 1_024, 3 * 1_024 * 1_024], "1");

    const result = await fetchClinicalRetrievalPage({
      fetchImpl: vi.fn().mockResolvedValue(streamed.response),
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_oversized", resourceType: "Observation" }),
    });

    expect(result).toEqual({
      errorCode: "provider-response-invalid",
      retryable: false,
      status: "unavailable",
    });
    expect(streamed.wasCanceled()).toBe(true);
    expect(harness.state.run.pageCount).toBe(0);
    expect(harness.state.run.providerRequestCount).toBe(1);
    expect(harness.state.run.egressBytes).toBeGreaterThan(0);
  });

  it("rejects malformed UTF-8 instead of persisting replacement characters", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    const prefix = new TextEncoder().encode('{"entry":[],"id":"');
    const suffix = new TextEncoder().encode('","resourceType":"Bundle","type":"searchset"}');
    const body = new Uint8Array(prefix.length + 1 + suffix.length);
    body.set(prefix);
    body[prefix.length] = 0xff;
    body.set(suffix, prefix.length + 1);

    const result = await fetchClinicalRetrievalPage({
      fetchImpl: vi.fn().mockResolvedValue(new Response(body, {
        headers: { "content-type": "application/fhir+json" },
      })),
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_invalid_utf8", resourceType: "Observation" }),
    });

    expect(result).toEqual({
      errorCode: "provider-response-invalid",
      retryable: false,
      status: "unavailable",
    });
    expect(harness.state.run.pageCount).toBe(0);
  });

  it("accepts a formally marked search OperationOutcome without treating it as the requested family", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    const result = await fetchClinicalRetrievalPage({
      fetchImpl: vi.fn().mockResolvedValue(fhirResponse({
        entry: [
          {
            resource: {
              resourceType: "Observation",
              id: "observation-1",
            },
            search: { mode: "match" },
          },
          {
            resource: {
              resourceType: "OperationOutcome",
              issue: [{ code: "informational", severity: "warning" }],
            },
            search: { mode: "outcome" },
          },
        ],
        resourceType: "Bundle",
        type: "searchset",
      })),
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_search_outcome", resourceType: "Observation" }),
    });

    expect(result).toMatchObject({ status: "page" });
    expect(harness.state.run.pageCount).toBe(1);
  });

  it("deduplicates concurrent claims for the same page across distinct caller request ids", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    const fetchStarted = deferred<void>();
    const releaseFetch = deferred<Response>();
    const fetchImpl = vi.fn(async () => {
      fetchStarted.resolve();
      return releaseFetch.promise;
    });

    const first = fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_same_page_1", resourceType: "Observation" }),
    });
    await fetchStarted.promise;
    const duplicate = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_same_page_2", resourceType: "Observation" }),
    });
    releaseFetch.resolve(fhirResponse({ entry: [], resourceType: "Bundle", type: "searchset" }));

    await expect(first).resolves.toMatchObject({ status: "page" });
    expect(duplicate).toEqual({
      errorCode: "request-in-progress",
      retryable: true,
      status: "unavailable",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(harness.state.run.providerRequestCount).toBe(1);
    expect(harness.state.run.pageCount).toBe(1);
  });

  it("cannot reclaim a page from a snapshot taken before another claimant completes", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    const firstFetchStarted = deferred<void>();
    const releaseFirstFetch = deferred<Response>();
    const staleSnapshotTaken = deferred<void>();
    const releaseStaleSnapshot = deferred<void>();
    const fetchImpl = vi.fn(async () => {
      firstFetchStarted.resolve();
      return releaseFirstFetch.promise;
    });
    const request = pageRequest({ requestId: "request_completion_race", resourceType: "Observation" });

    const first = fetchClinicalRetrievalPage({ fetchImpl, memberId: MEMBER_ID, request });
    await firstFetchStarted.promise;
    harness.hooks.afterRequestUpsert = async () => {
      staleSnapshotTaken.resolve();
      await releaseStaleSnapshot.promise;
    };
    const racingClaim = fetchClinicalRetrievalPage({ fetchImpl, memberId: MEMBER_ID, request });
    await staleSnapshotTaken.promise;

    releaseFirstFetch.resolve(fhirResponse({ entry: [], resourceType: "Bundle", type: "searchset" }));
    await expect(first).resolves.toMatchObject({ status: "page" });
    releaseStaleSnapshot.resolve();

    await expect(racingClaim).resolves.toEqual({
      errorCode: "request-in-progress",
      retryable: true,
      status: "unavailable",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(harness.state.run.pageCount).toBe(1);
    expect([...harness.state.requests.values()][0]?.claimVersion).toBe(3);
  });

  it("charges completed same-page replays without double-counting the logical page", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    const fetchImpl = vi.fn().mockImplementation(async () => fhirResponse({
      entry: [],
      resourceType: "Bundle",
      type: "searchset",
    }));

    const first = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_replay_1", resourceType: "Observation" }),
    });
    const replay = await fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_replay_2", resourceType: "Observation" }),
    });

    expect(first.status).toBe("page");
    expect(replay.status).toBe("page");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(harness.state.run.providerRequestCount).toBe(2);
    expect(harness.state.run.pageCount).toBe(1);
    expect(harness.state.run.egressBytes).toBe(2 * Buffer.byteLength(JSON.stringify({ entry: [], resourceType: "Bundle", type: "searchset" })));
  });

  it("uses claim-version CAS so a stale claimant cannot double-count a page", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T16:00:00.000Z"));
    const harness = createHarness(["Patient", "Observation"]);
    const firstFetchStarted = deferred<void>();
    const releaseFirstFetch = deferred<Response>();
    let fetchCount = 0;
    const fetchImpl = vi.fn(async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        firstFetchStarted.resolve();
        return releaseFirstFetch.promise;
      }
      return fhirResponse({ entry: [], resourceType: "Bundle", type: "searchset" });
    });
    const request = pageRequest({ requestId: "request_race", resourceType: "Observation" });

    const staleClaim = fetchClinicalRetrievalPage({ fetchImpl, memberId: MEMBER_ID, request });
    await firstFetchStarted.promise;
    vi.setSystemTime(new Date("2026-07-10T16:00:31.000Z"));
    const reclaimResult = await fetchClinicalRetrievalPage({ fetchImpl, memberId: MEMBER_ID, request });
    releaseFirstFetch.resolve(fhirResponse({ entry: [], resourceType: "Bundle", type: "searchset" }));
    const staleResult = await staleClaim;

    expect(reclaimResult.status).toBe("page");
    expect(staleResult).toEqual({
      errorCode: "request-superseded",
      retryable: true,
      status: "unavailable",
    });
    expect(harness.state.run.pageCount).toBe(1);
    expect([...harness.state.requests.values()][0]).toMatchObject({
      claimVersion: 4,
      responseBytes: expect.any(Number),
    });
  });

  it("requires authorization without provider egress when the access token is near expiry", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    harness.state.run.connection.accessTokenExpiresAt = new Date(Date.now() + 30_000);
    const fetchImpl = vi.fn().mockResolvedValue(fhirResponse({
      entry: [],
      resourceType: "Bundle",
      type: "searchset",
    }));

    await expect(fetchClinicalRetrievalPage({
      fetchImpl,
      memberId: MEMBER_ID,
      request: pageRequest({ requestId: "request_expiring", resourceType: "Observation" }),
    })).resolves.toEqual({
      errorCode: "authorization-required",
      retryable: false,
      status: "unavailable",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.state.run.connection).toMatchObject({
      accessTokenEncrypted: null,
      patientIdEncrypted: null,
      status: "needs_reauth",
    });
    expect(harness.state.run.status).toBe("needs_reauth");
  });

  it.each(["completed", "partial"] as const)("retains renewable patient access after a %s check", async (status) => {
    const harness = createHarness(["Patient", "Observation"]);
    Object.assign(harness.state.run.connection, { refreshTokenEncrypted: "sealed-refresh" });
    const access = harness.state.run.connection.accessTokenEncrypted;
    const patient = harness.state.run.connection.patientIdEncrypted;
    await recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request: {
      ...outcomeIdentity(), counts: outcomeCounts(), generation: 1, runId: RUN_ID, status,
    } });
    expect(harness.state.run.connection).toMatchObject({ accessTokenEncrypted: access,
      patientIdEncrypted: patient, refreshTokenEncrypted: "sealed-refresh", nextSyncAt: expect.any(Date), lastCheckedAt: expect.any(Date) });
  });

  it("requeues a preempted run and accepts a reordered idempotent completion", async () => {
    const harness = createHarness(["Patient", "Observation"]);
    harness.state.run.status = "retrieving";
    await recordClinicalRetrievalOutcome({
      memberId: MEMBER_ID,
      request: {...outcomeIdentity(),
        counts: outcomeCounts(),
        errorCode: "runtime-preempted",
        generation: 1,
        runId: RUN_ID,
        status: "preempted",
      },
    });
    expect(harness.state.run).toMatchObject({
      completedAt: null,
      pageCount: 0,
      status: "queued",
    });
    await expect(readClinicalRetrievalRun({
      generation: 1,
      memberId: MEMBER_ID,
      runId: RUN_ID,
    })).resolves.toMatchObject({ status: "ready" });

    const counts = outcomeCounts();
    await recordClinicalRetrievalOutcome({
      memberId: MEMBER_ID,
      request: {...outcomeIdentity(),  counts, generation: 1, runId: RUN_ID, status: "completed" },
    });
    const updateCount = harness.runUpdateCalls.length;
    const reorderedCounts = {
      supersededCount: counts.supersededCount,
      skippedExistingCount: counts.skippedExistingCount,
      reviewDecisionCount: counts.reviewDecisionCount,
      retractedCount: counts.retractedCount,
      rawFileCount: counts.rawFileCount,
      fetchedResourceFamilyCount: counts.fetchedResourceFamilyCount,
      fetchedPageCount: counts.fetchedPageCount,
      executableDecisionCount: counts.executableDecisionCount,
      createdCount: counts.createdCount,
    };
    await recordClinicalRetrievalOutcome({
      memberId: MEMBER_ID,
      request: {...outcomeIdentity(),
        counts: reorderedCounts,
        generation: 1,
        runId: RUN_ID,
        status: "completed",
      },
    });

    expect(harness.state.run.status).toBe("complete");
    expect(harness.runUpdateCalls).toHaveLength(updateCount);
  });

  it("binds query-aware terminal outcomes to the frozen slice plan", async () => {
    const frozenSlices = buildEpicBetaRetrievalPlan({
      frozenAt: new Date("2026-07-10T15:00:00.000Z"),
      pageCount: EPIC_BETA_FHIR_PAGE_COUNT,
      resourceTypes: ["Patient", "Observation"],
    }).slices.map((slice) => ({
      queryScopeId: slice.queryScopeId,
      sliceId: slice.sliceId,
    }));
    const harness = createHarness(["Patient", "Observation"], "query-slices-v2");
    const counts = outcomeCounts();
    await recordClinicalRetrievalOutcome({
      memberId: MEMBER_ID,
      request: {
        counts,
        generation: 1,
        retrievalProtocol: "query-slices-v2",
        retrievalSlices: frozenSlices,
        runId: RUN_ID,
        status: "completed",
      },
    });
    expect(harness.state.run.status).toBe("complete");

    const mismatched = createHarness(["Patient", "Observation"], "query-slices-v2");
    await expect(recordClinicalRetrievalOutcome({
      memberId: MEMBER_ID,
      request: {
        counts,
        generation: 1,
        retrievalProtocol: "query-slices-v2",
        retrievalSlices: [...frozenSlices].reverse(),
        runId: RUN_ID,
        status: "completed",
      },
    })).rejects.toMatchObject({ code: "CLINICAL_RECORD_OUTCOME_CONFLICT" });
    expect(mismatched.state.run).toMatchObject({ status: "failed", completedAt: expect.any(Date), lastErrorCode: "outcome-conflict", outcomeCountsJson: null });


  });

  it("rejects terminal and preempted outcomes when reconnect advances the generation", async () => {
    const terminal = createHarness(["Patient", "Observation"]);
    terminal.hooks.beforeConnectionUpdateMany = () => {
      terminal.state.run.connection.retrievalGeneration = 2;
      terminal.state.run.status = "canceled";
      terminal.state.run.completedAt = new Date("2026-07-10T17:00:00.000Z");
    };
    await expect(recordClinicalRetrievalOutcome({
      memberId: MEMBER_ID,
      request: {...outcomeIdentity(),
        counts: outcomeCounts(),
        generation: 1,
        runId: RUN_ID,
        status: "completed",
      },
    })).rejects.toMatchObject({ code: "CLINICAL_RECORD_RUN_STALE" });
    expect(terminal.state.run.status).toBe("canceled");
    expect(terminal.state.run.connection.status).toBe("active");

    const preempted = createHarness(["Patient", "Observation"]);
    preempted.state.run.status = "retrieving";
    preempted.hooks.beforeRunUpdateMany = () => {
      preempted.state.run.connection.retrievalGeneration = 2;
      preempted.state.run.status = "canceled";
      preempted.state.run.completedAt = new Date("2026-07-10T17:01:00.000Z");
    };
    await expect(recordClinicalRetrievalOutcome({
      memberId: MEMBER_ID,
      request: {...outcomeIdentity(),
        counts: outcomeCounts(),
        generation: 1,
        runId: RUN_ID,
        status: "preempted",
      },
    })).rejects.toMatchObject({ code: "CLINICAL_RECORD_RUN_STALE" });
    expect(preempted.state.run.status).toBe("canceled");
  });
});

describe("athenahealth patient-bound page transport", () => {
  it("imports the published patient and encounter pages into the vault and records completion", async () => {
    vi.clearAllMocks();
    mocks.readClinicalTransportAccess.mockResolvedValue(true);
    const h = createHarness(["Patient"]);
    const { fhirBaseUrl, id } = ATHENA_PREVIEW_ENTRY;
    const scopes = ["patient/Patient.read", "patient/Encounter.read"];
    Object.assign(h.state.run.connection, { sourceSystem: "athena-fhir", providerDirectoryEntryId: id,
      fhirBaseHash: sha256Hex(fhirBaseUrl), requestedScopesJson: scopes });
    h.state.run.retrievalPlanJson = buildAthenaRetrievalPlan(["Patient", "Encounter"]);
    h.state.run.grantedScopesJson = scopes;
    mocks.openClinicalConnectionFhirBaseUrl.mockResolvedValue(fhirBaseUrl);
    const descriptor = await readClinicalRetrievalRun({ memberId: MEMBER_ID, generation: 1, runId: RUN_ID });
    if (descriptor.status !== "ready") throw new Error("Expected an athenahealth retrieval run.");
    expect(descriptor.run.sourceSystem).toBe("athena-fhir");
    const pages: ClinicalFhirSnapshotPage[] = [];
    for (const slice of descriptor.run.retrievalSlices) {
      const page = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, request: { cursor: null, generation: 1,
        requestId: "fixture-" + slice.queryScopeId, retrievalProtocol: "query-slices-v2", resourceType: slice.resourceType,
        queryScopeId: slice.queryScopeId, queryFingerprint: slice.queryFingerprint, sliceId: slice.sliceId, runId: RUN_ID },
        fetchImpl: async url => new URL(String(url)).pathname.endsWith("/Encounter")
          ? fhirResponse({ resourceType: "Bundle", type: "searchset", entry: [{ resource: { resourceType: "Encounter", id: "synthetic-visit",
              status: "finished", class: { code: "AMB" }, subject: { reference: "Patient/patient-1" }, period: { start: "2026-05-04" } } }] })
          : fhirResponse({ resourceType: "Patient", id: "patient-1" }) });
      if (page.status !== "page") throw new Error("Expected an athenahealth chart page.");
      pages.push({ content: page.body, resourceType: slice.resourceType, queryScopeId: slice.queryScopeId,
          sliceId: slice.sliceId, ...(page.pageUrlHash ? { pageUrlHash: page.pageUrlHash } : {}) });
    }
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "clinical-athena-fixture-"));
    const completedRetrievalSlices = descriptor.run.retrievalSlices.map(({ queryScopeId, sliceId }) => ({ queryScopeId, sliceId }));
    try {
      await initializeVault({ vaultRoot, timezone: "UTC" });
      const result = await importClinicalFhirSnapshot({ ...descriptor.run, pages, completedRetrievalSlices, vaultRoot });
      expect(result.rawFileCount).toBeGreaterThan(0);
      await recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request: parseHostedClinicalRecordsRecordOutcomeRequest({
        generation: 1, runId: RUN_ID, status: "completed", retrievalProtocol: "query-slices-v2", retrievalSlices: completedRetrievalSlices,
        counts: { ...outcomeCounts(), fetchedPageCount: pages.length },
      }) });
      expect(h.state.run.status).toBe("complete");
    } finally { await rm(vaultRoot, { recursive: true, force: true }); }
  });

  it("reads the frozen laboratory family, rejects off-host pagination and honors the traffic pause before egress", async () => {
    vi.clearAllMocks();
    mocks.readClinicalTransportAccess.mockResolvedValue(true);
    const h = createHarness(["Patient"]);
    const { fhirBaseUrl, id } = ATHENA_PREVIEW_ENTRY;
    const plan = buildAthenaRetrievalPlan(["Patient", "Observation"]);
    const scopes = ["patient/Patient.read", "patient/Observation.read"];
    Object.assign(h.state.run.connection, { sourceSystem: "athena-fhir", providerDirectoryEntryId: id,
      fhirBaseHash: sha256Hex(fhirBaseUrl), requestedScopesJson: scopes });
    h.state.run.retrievalPlanJson = plan;
    h.state.run.grantedScopesJson = scopes;
    mocks.openClinicalConnectionFhirBaseUrl.mockResolvedValue(fhirBaseUrl);
    const slice = plan.slices.find(family => family.queryScopeId === "labs")!;
    const request = { cursor: null, generation: 1, requestId: "sample-labs", resourceType: slice.resourceType, runId: RUN_ID,
      retrievalProtocol: "query-slices-v2" as const, queryScopeId: slice.queryScopeId,
      queryFingerprint: slice.queryFingerprint, sliceId: slice.sliceId };
    const fetchImpl = vi.fn<typeof fetch>(async () => fhirResponse({ resourceType: "Bundle", type: "searchset", entry: [] }));
    vi.stubEnv("CLINICAL_RECORDS_ATHENA_DISABLED", "1");
    try {
      await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request })).resolves.toMatchObject({
        errorCode: "integration-disabled", retryable: true,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      vi.stubEnv("CLINICAL_RECORDS_ATHENA_DISABLED", "0");
      await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request })).resolves.toMatchObject({ status: "page" });
      const url = new URL(String(fetchImpl.mock.calls[0]![0]));
      expect(url.origin + url.pathname).toBe(fhirBaseUrl + "/Observation");
      expect(Object.fromEntries(url.searchParams)).toEqual({ patient: "Patient/patient-1", _count: "100", category: "laboratory" });
      fetchImpl.mockResolvedValueOnce(fhirResponse({ resourceType: "Bundle", type: "searchset", entry: [],
        link: [{ relation: "next", url: "https://unregistered.example.test/fhir/r4/Observation" }] }));
      const refused = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: { ...request, requestId: "another-lab-read" } });
      expect(refused.status).toBe("unavailable");
    } finally { vi.unstubAllEnvs(); }
  });
});

describe("Oracle runs at the Web retrieval boundary", () => {
  const ORACLE_BASE = oracleWireProfile.base;
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readClinicalTransportAccess.mockResolvedValue(true);
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  function oracleHarness(resourceTypes: string[]) {
    const harness = createHarness(["Patient"]);
    Object.assign(harness.state.run.connection, { sourceSystem: "cerner-fhir", providerDirectoryEntryId: "oracle-0123456789abcdef0123",
      fhirBaseHash: sha256Hex(ORACLE_BASE), requestedScopesJson: resourceTypes.map((type) => `patient/${type}.read`) });
    harness.state.run.retrievalPlanJson = buildOracleRetrievalPlan({ resourceTypes });
    harness.state.run.grantedScopesJson = [...resourceTypes.map((type) => `patient/${type}.read`), "patient/Binary.read"];
    mocks.openClinicalConnectionFhirBaseUrl.mockResolvedValue(ORACLE_BASE);
    return harness;
  }
  function slice(harness: ReturnType<typeof createHarness>, queryScopeId: string): ClinicalFhirRetrievalSlice {
    return clinicalFhirRetrievalSliceSchema.parse(
      (harness.state.run.retrievalPlanJson as { slices: ClinicalFhirRetrievalSlice[] }).slices.find((entry) => entry.queryScopeId === queryScopeId));
  }
  function request(retrievalSlice: ClinicalFhirRetrievalSlice, requestId: string, cursor: string | null = null) {
    return { cursor, generation: 1, requestId, resourceType: retrievalSlice.resourceType, runId: RUN_ID,
      retrievalProtocol: "query-slices-v2" as const, queryScopeId: retrievalSlice.queryScopeId,
      queryFingerprint: retrievalSlice.queryFingerprint, sliceId: retrievalSlice.sliceId };
  }
  const resource = (resourceType: string, id: string, extra: Record<string, unknown> = {}) => ({
    resourceType, id, status: resourceType === "ServiceRequest" ? "active" : "completed",
    meta: { lastUpdated: "2026-11-01T12:00:00.000Z" }, subject: { reference: "Patient/patient-1" }, ...extra,
  });

  it("finishes a 39-second lifetime page, fences its claim and resumes after gateway failures", async () => {
    const harness = oracleHarness(["Patient", "Procedure", "Condition"]);
    const portal = createClinicalVendorSimulator(oracleWireProfile, {}, "access-token");
    portal.setSearchResults("Procedure", null, Array.from({ length: 587 }, (_, index) => resource("Procedure", `sample-${index}`)));
    vi.useFakeTimers();
    // Native AbortSignal.timeout uses an internal clock. Drive its deadline with the scenario clock.
    const deadlines = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const runPage = (id: string, oracleLifetimeSearch = true) => fetchClinicalRetrievalPage({ oracleLifetimeSearch, memberId: MEMBER_ID, fetchImpl: portal.fetchImpl,
      request: request(slice(harness, id), id) });
    function delayedPage(delay: number, status = 200) {
      const started = deferred<void>();
      portal.onNext("search", (response, _url, signal) => new Promise((resolve, reject) => {
        started.resolve();
        const timer = setTimeout(() => resolve(status === 200 ? response : new Response(null, { status })), delay);
        signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      }));
      return started.promise;
    }
    try {
      const legacyStarted = delayedPage(39_000);
      const legacy = runPage("procedures", false);
      await legacyStarted;
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(legacy).resolves.toMatchObject({ status: "unavailable", retryable: true });
      const started = delayedPage(39_000);
      const pending = runPage("procedures");
      await started;
      await vi.advanceTimersByTimeAsync(31_000);
      const duplicate = await runPage("procedures", false);
      expect(duplicate.status === "unavailable" && duplicate.errorCode).toBe("request-in-progress");
      await vi.advanceTimersByTimeAsync(8_000);
      const first = await pending;
      expect(first.status).toBe("page");
      if (first.status === "page") expect(JSON.parse(first.body).entry).toHaveLength(587);

      for (const status of [504, 502]) {
        const started = delayedPage(55_000, status);
        const attempt = runPage("conditions");
        await started;
        await vi.advanceTimersByTimeAsync(55_000);
        await expect(attempt).resolves.toMatchObject({ status: "unavailable", retryable: true });
      }
      await expect(runPage("conditions")).resolves.toMatchObject({ status: "page" });
      expect(portal.requests).toHaveLength(5);
      expect(harness.state.run.pageCount).toBe(2);
    } finally { deadlines.mockRestore(); vi.useRealTimers(); }
  });

  // 65 = 20 claims scaled from the ordinary 20-second page window to the 65-second negotiated one.
  // A request row starts at claim version 1, so a ceiling of N allows N - 1 provider attempts.
  it.each([
    { label: "a negotiated lifetime page", capable: true, daily: false, ceiling: 65 },
    // The saved slice, not the header, sets the ceiling: a rolled-back caller keeps it.
    { label: "a saved lifetime page whose caller sends no hint", capable: false, daily: false, ceiling: 65 },
    { label: "a capable caller on a daily window", capable: true, daily: true, ceiling: 20 },
  ])("stops retrying a permanent gateway outage for $label at its claim ceiling", async ({ capable, daily, ceiling }) => {
    const families = ["Patient", "Procedure"];
    const harness = oracleHarness(families);
    if (daily) {
      harness.state.run.retrievalPlanJson = buildOracleDailyRetrievalPlan({
        previous: buildOracleRetrievalPlan({ resourceTypes: families }), generation: 2, now: new Date(),
      });
    }
    const portal = createClinicalVendorSimulator(oracleWireProfile, {}, "access-token");
    const page = request(slice(harness, "procedures"), "gateway-outage");
    const runPage = () => fetchClinicalRetrievalPage({
      memberId: MEMBER_ID, oracleLifetimeSearch: capable, fetchImpl: portal.fetchImpl, request: page,
    });
    for (let attempt = 1; attempt < ceiling; attempt += 1) {
      portal.onNext("search", () => new Response(null, { status: 504 }));
      await expect(runPage()).resolves.toMatchObject({ status: "unavailable", retryable: true });
    }
    await expect(runPage()).resolves.toMatchObject({ errorCode: "request-retry-limit-reached", retryable: false });
    expect(portal.requests).toHaveLength(ceiling - 1);
    expect(harness.state.run.pageCount).toBe(0);
  });

  it("keeps the ordinary claim ceiling for Epic even with a capable caller", async () => {
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", "epic-test");
    createHarness(["Patient", "Observation"]);
    const fetchImpl = vi.fn(async () => new Response(null, { status: 504 }));
    const page = pageRequest({ requestId: "gateway-outage", resourceType: "Observation" });
    const runPage = () => fetchClinicalRetrievalPage({ memberId: MEMBER_ID, oracleLifetimeSearch: true, fetchImpl, request: page });
    for (let attempt = 1; attempt < 20; attempt += 1) {
      await expect(runPage()).resolves.toMatchObject({ status: "unavailable", retryable: true });
    }
    await expect(runPage()).resolves.toMatchObject({ errorCode: "request-retry-limit-reached", retryable: false });
    expect(fetchImpl).toHaveBeenCalledTimes(19);
  });

  it("keeps the ordinary deadline for a daily window and a Patient read with a capable caller", async () => {
    const families = ["Patient", "Procedure"];
    const harness = oracleHarness(families);
    harness.state.run.retrievalPlanJson = buildOracleDailyRetrievalPlan({
      previous: buildOracleRetrievalPlan({ resourceTypes: families }), generation: 2, now: new Date(),
    });
    const portal = createClinicalVendorSimulator(oracleWireProfile, {}, "access-token");
    const deadlines = vi.spyOn(AbortSignal, "timeout");
    try {
      for (const id of ["patient-demographics", "procedures"]) {
        await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, oracleLifetimeSearch: true,
          fetchImpl: portal.fetchImpl, request: request(slice(harness, id), id) })).resolves.toMatchObject({ status: "page" });
        expect(deadlines).toHaveBeenLastCalledWith(20_000);
      }
    } finally { deadlines.mockRestore(); }
  });

  it("keeps every frozen Epic request byte-identical through the vendor dispatch", async () => {
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", "epic-test");
    const deadlines = vi.spyOn(AbortSignal, "timeout");
    for (const row of baseline) {
      const harness = createHarness(["Patient"]);
      const frozen = clinicalFhirRetrievalSliceSchema.parse(row.slice);
      harness.state.run.retrievalPlanJson = { schemaVersion: "murph.clinical-retrieval-plan.v1", slices: [frozen] };
      const fetchImpl = vi.fn(async () => fhirResponse(frozen.resourceType === "Patient"
        ? { resourceType: "Patient", id: "patient-1" } : { resourceType: "Bundle", entry: [] }));
      await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, oracleLifetimeSearch: true, request: request(frozen, `epic-${frozen.queryScopeId}`) }))
        .resolves.toMatchObject({ status: "page" });
      expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toBe(row.url);
      expect(deadlines).toHaveBeenLastCalledWith(20_000);
    }
    deadlines.mockRestore();
  });

  it("builds Oracle requests from its own catalog and refuses another vendor's frozen identity before egress", async () => {
    const harness = oracleHarness(["Patient", "Observation", "ServiceRequest", "AllergyIntolerance"]);
    const fetchImpl = vi.fn(async (url: URL | RequestInfo) => fhirResponse(String(url).includes("/Patient/")
      ? { resourceType: "Patient", id: "patient-1" } : { resourceType: "Bundle", entry: [] }));
    for (const queryScopeId of ["patient-demographics", "observations", "service-request-referrals"]) {
      await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: request(slice(harness, queryScopeId), queryScopeId) }))
        .resolves.toMatchObject({ status: "page" });
    }
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      `${ORACLE_BASE}/Patient/patient-1`,
      `${ORACLE_BASE}/Observation?patient=patient-1&_count=200`,
      `${ORACLE_BASE}/ServiceRequest?patient=patient-1&category=http%3A%2F%2Fsnomed.info%2Fsct%7C386053000&_count=100`,
    ]);
    // Both catalogs use the id "allergies"; only the fingerprint inside the run's own catalog resolves.
    const epicAllergies = buildEpicBetaRetrievalPlan({ frozenAt: new Date("2026-11-26T12:00:00Z"), pageCount: "100",
      resourceTypes: ["AllergyIntolerance"] }).slices[0]!;
    const oracleAllergies = slice(harness, "allergies");
    harness.state.run.retrievalPlanJson = { schemaVersion: "murph.clinical-retrieval-plan.v1", slices: [epicAllergies] };
    await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: request(epicAllergies, "cross-epic") }))
      .resolves.toEqual({ status: "unavailable", errorCode: "page-cursor-invalid", retryable: false });
    const epic = createHarness(["Patient"]);
    epic.state.run.retrievalPlanJson = { schemaVersion: "murph.clinical-retrieval-plan.v1", slices: [oracleAllergies] };
    await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: request(oracleAllergies, "cross-oracle") }))
      .resolves.toEqual({ status: "unavailable", errorCode: "page-cursor-invalid", retryable: false });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("follows Oracle -pageContext links only on the same origin and family path", async () => {
    const next = `${ORACLE_BASE}/ServiceRequest?patient=patient-1&_count=100&-pageContext=c3ludGhldGlj&-pageDirection=NEXT`;
    for (const [link, expected] of [
      [next, "page"],
      [next.replace("https://fhir-myrecord.cerner.com", "https://authorization.cerner.com"), "provider-response-invalid"],
      [next.replace("/ServiceRequest?", "/Patient?"), "provider-response-invalid"],
      [next.replace("0aB1cD2e-synthetic", "another-tenant"), "provider-response-invalid"],
    ] as const) {
      const harness = oracleHarness(["Patient", "ServiceRequest"]);
      const general = slice(harness, "service-requests");
      const fetchImpl = vi.fn(async () => fhirResponse({ resourceType: "Bundle", entry: [], link: [{ relation: "next", url: link }] }));
      const first = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: request(general, "first") });
      if (expected !== "page") {
        expect(first).toEqual({ status: "unavailable", errorCode: expected, retryable: false });
        continue;
      }
      if (first.status !== "page" || !first.nextCursor) throw new Error("Expected an Oracle continuation cursor.");
      await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: request(general, "second", first.nextCursor) });
      expect(String((fetchImpl.mock.calls[1] as unknown[])[0])).toBe(next);
    }
  });

  it.each([500, 587, CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE, CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE + 1])(
    "admits an unpaged %i-entry Procedure page only within the shared resource bound", async (entries) => {
      const harness = oracleHarness(["Patient", "Procedure"]);
      const body = { resourceType: "Bundle", type: "searchset",
        entry: Array.from({ length: entries }, (_, index) => ({ resource: resource("Procedure", `procedure-${index}`) })) };
      const result = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl: vi.fn(async () => fhirResponse(body)),
        request: request(slice(harness, "procedures"), `procedures-${entries}`) });
      if (entries > CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE) {
        expect(result).toEqual({ status: "unavailable", errorCode: "provider-response-invalid", retryable: false });
      } else {
        const page = parseHostedClinicalRecordsFetchPageResponse(JSON.parse(JSON.stringify(result)));
        if (page.status !== "page") throw new Error("Expected an admitted page.");
        expect(JSON.parse(page.body).entry).toHaveLength(entries);
      }
    });

  it("refuses a query outside the Oracle catalog permanently", async () => {
    const harness = oracleHarness(["Patient", "Observation"]);
    const epicOnly = buildEpicBetaRetrievalPlan({ frozenAt: new Date("2026-11-26T12:00:00Z"), pageCount: "100",
      resourceTypes: ["Observation"] }).slices[0]!;
    harness.state.run.retrievalPlanJson = { schemaVersion: "murph.clinical-retrieval-plan.v1", slices: [epicOnly] };
    const fetchImpl = vi.fn();
    await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: request(epicOnly, "epic-only") }))
      .resolves.toEqual({ status: "unavailable", errorCode: "query-unavailable", retryable: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("pauses page and document egress, including issued tickets, with the kill switch", async () => {
    const harness = oracleHarness(["Patient", "DocumentReference"]);
    const fetchImpl = vi.fn(async (url: URL | RequestInfo) => String(url).includes("/Binary/")
      ? fhirResponse({ resourceType: "Binary", id: "document-1", contentType: "text/plain", data: Buffer.from("Synthetic note").toString("base64") })
      : fhirResponse({ resourceType: "Bundle", entry: [{ resource: resource("DocumentReference", "note-1", { status: "current",
          content: [{ attachment: { url: `${ORACLE_BASE}/Binary/document-1`, contentType: "text/plain", size: 14 } }] }) }] }));
    const documents = slice(harness, "document-references");
    const page = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: request(documents, "documents") });
    const issued = page.status === "page" ? page.documents?.[0]?.ticket : null;
    if (!issued) throw new Error("Expected a document ticket.");
    const ticket = { runId: RUN_ID, generation: 1, ticket: issued };
    expect(parseHostedClinicalRecordsFetchDocumentResponse(await fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl, request: ticket })))
      .toMatchObject({ status: "document", mediaType: "text/plain" });
    vi.stubEnv("CLINICAL_RECORDS_ORACLE_DISABLED", "true");
    const calls = fetchImpl.mock.calls.length;
    // Retryable, so the runtime keeps its checkpoint instead of recording the slices as lost.
    await expect(fetchClinicalRetrievalDocument({ memberId: MEMBER_ID, fetchImpl, request: ticket }))
      .resolves.toEqual({ status: "unavailable", errorCode: "integration-disabled", retryable: true });
    await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: request(documents, "documents-again") }))
      .resolves.toEqual({ status: "unavailable", errorCode: "integration-disabled", retryable: true });
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
    expect(harness.state.run).toMatchObject({ completedAt: null, status: "retrieving" });
    vi.stubEnv("CLINICAL_RECORDS_ORACLE_DISABLED", "0");
    await expect(fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl, request: request(documents, "documents-resumed") }))
      .resolves.toMatchObject({ status: "page" });
  });

  it("carries a cerner-fhir run through read-run, fetch-page, the vault importer and record-outcome", async () => {
    const harness = oracleHarness(["Patient", "Procedure", "ServiceRequest"]);
    const descriptor = parseHostedClinicalRecordsReadRunResponse(JSON.parse(JSON.stringify(
      await readClinicalRetrievalRun({ memberId: MEMBER_ID, generation: 1, runId: RUN_ID }))));
    if (descriptor.status !== "ready") throw new Error("Expected a runnable Oracle descriptor.");
    expect(descriptor.run).toMatchObject({ sourceSystem: "cerner-fhir", providerDirectoryEntryId: "oracle-0123456789abcdef0123",
      fhirBaseUrlHash: sha256Hex(ORACLE_BASE) });
    const order = (id: string, extra: Record<string, unknown> = {}) => resource("ServiceRequest", id, {
      intent: "order", code: { text: "Synthetic order" }, authoredOn: "2026-10-01T12:00:00.000Z", ...extra });
    const next = `${ORACLE_BASE}/ServiceRequest?patient=patient-1&_count=100&-pageContext=c3ludGhldGlj`;
    const fetchImpl = vi.fn(async (url: URL | RequestInfo) => {
      const target = new URL(String(url));
      if (target.pathname.includes("/Patient/")) return fhirResponse({ resourceType: "Patient", id: "patient-1" });
      const bundle = (resources: unknown[], link?: string) => fhirResponse({ resourceType: "Bundle", type: "searchset",
        entry: resources.map((entry) => ({ resource: entry })), ...(link ? { link: [{ relation: "next", url: link }] } : {}) });
      if (target.pathname.endsWith("/Procedure")) {
        return bundle(Array.from({ length: 587 }, (_, index) => resource("Procedure", `procedure-${index}`, {
          code: { text: "Synthetic procedure" }, performedDateTime: "2026-10-01T12:00:00.000Z" })));
      }
      if (target.searchParams.has("category")) {
        return bundle([order("referral-1", { code: { text: "Synthetic physical therapy referral" },
          category: [{ coding: [{ system: "http://snomed.info/sct", code: "386053000" }] }] })]);
      }
      // Oracle can repeat an id on a later page; the same version must stay idempotent.
      return target.searchParams.has("-pageContext") ? bundle([order("order-2"), order("order-3")]) : bundle([order("order-1"), order("order-2")], next);
    });
    const pages: ClinicalFhirSnapshotPage[] = [];
    for (const retrievalSlice of descriptor.run.retrievalSlices) {
      let cursor: string | null = null;
      do {
        const raw = await fetchClinicalRetrievalPage({ memberId: MEMBER_ID, fetchImpl,
          request: parseHostedClinicalRecordsFetchPageRequest(request(retrievalSlice, `page-${pages.length}`, cursor)) });
        const page = parseHostedClinicalRecordsFetchPageResponse(JSON.parse(JSON.stringify(raw)));
        if (page.status !== "page") throw new Error(`Expected page: ${page.errorCode}`);
        pages.push({ content: page.body, resourceType: retrievalSlice.resourceType, queryScopeId: retrievalSlice.queryScopeId,
          sliceId: retrievalSlice.sliceId, ...(page.pageUrlHash ? { pageUrlHash: page.pageUrlHash } : {}) });
        cursor = page.nextCursor;
      } while (cursor);
    }
    expect(pages.map((page) => page.queryScopeId)).toEqual(["patient-demographics", "procedures", "service-requests",
      "service-requests", "service-request-referrals"]);
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "clinical-web-oracle-"));
    try {
      await initializeVault({ vaultRoot, timezone: "UTC" });
      const result = await importClinicalFhirSnapshot({ ...descriptor.run, pages, vaultRoot,
        completedRetrievalSlices: descriptor.run.retrievalSlices.map(({ queryScopeId, sliceId }) => ({ queryScopeId, sliceId })) });
      expect(result.rawFileCount).toBeGreaterThan(0);
    } finally {
      await rm(vaultRoot, { recursive: true, force: true });
    }
    const outcome = parseHostedClinicalRecordsRecordOutcomeRequest({ generation: 1, runId: RUN_ID, status: "completed",
      retrievalProtocol: "query-slices-v2", counts: { ...outcomeCounts(), fetchedPageCount: pages.length },
      retrievalSlices: descriptor.run.retrievalSlices.map(({ queryScopeId, sliceId }) => ({ queryScopeId, sliceId })) });
    await recordClinicalRetrievalOutcome({ memberId: MEMBER_ID, request: outcome });
    expect(harness.state.run).toMatchObject({ status: "complete", pageCount: pages.length });
    expect(harness.state.run.connection).toMatchObject({ status: "active", lastSyncCompletedAt: expect.any(Date) });
  });
});

function createHarness(
  resourceTypes: string[],
  retrievalProtocol: "query-slices-v2" | null = "query-slices-v2",
) {
  const cursorPlaintexts = new Map<string, string>();
  const runUpdateCalls: Array<Record<string, unknown>> = [];
  const hooks: {
    afterRequestUpsert: (() => Promise<void>) | null;
    beforeConnectionUpdateMany: (() => void) | null;
    beforeRunUpdateMany: (() => void) | null;
  } = {
    afterRequestUpsert: null,
    beforeConnectionUpdateMany: null,
    beforeRunUpdateMany: null,
  };
  const state = {
    requests: new Map<string, RetrievalRequestRow>(),
    run: buildRun(resourceTypes, retrievalProtocol),
  };
  const requestApi = {
    updateMany: vi.fn(async (args: Record<string, unknown>) =>
      updateRetrievalRequest(state.requests, args)
    ),
    upsert: vi.fn(async (args: {
      create: RetrievalRequestRow;
      where: {
        runId_requestFingerprint: { requestFingerprint: string; runId: string };
      };
    }) => {
      const key = requestKey(args.where.runId_requestFingerprint);
      const existing = state.requests.get(key);
      let result: RetrievalRequestRow;
      if (existing) {
        result = { ...existing };
      } else {
        const created: RetrievalRequestRow = {
          ...args.create,
          claimVersion: 1,
          completedAt: null,
          reservedBytes: 0,
          responseBytes: null,
        };
        state.requests.set(key, created);
        result = { ...created };
      }
      const hook = hooks.afterRequestUpsert;
      hooks.afterRequestUpsert = null;
      await hook?.();
      return result;
    }),
  };
  const runApi = {
    update: vi.fn(async (args: { data: Record<string, unknown> }) => { applyRunUpdate(state.run, args.data); return snapshotRun(state.run); }),
    findFirst: vi.fn(async (args?: {
      where?: { generation?: number; id?: string; memberId?: string };
    }) => {
      const where = args?.where;
      if (
        (where?.generation !== undefined && where.generation !== state.run.generation)
        || (where?.id !== undefined && where.id !== state.run.id)
        || (where?.memberId !== undefined && where.memberId !== state.run.memberId)
      ) return null;
      return snapshotRun(state.run);
    }),
    updateMany: vi.fn(async (args: {
      data: Record<string, unknown>;
      where?: Record<string, unknown>;
    }) => {
      const hook = hooks.beforeRunUpdateMany;
      hooks.beforeRunUpdateMany = null;
      hook?.();
      const where = args.where ?? {};
      const connectionWhere = where.connection as {
        tokenVersion?: number;
        retrievalGeneration?: number;
        status?: { in: string[] };
      } | undefined;
      if (
        (where.completedAt === null && state.run.completedAt !== null)
        || (where.startedAt === null && state.run.startedAt !== null)
        || (typeof where.generation === "number" && where.generation !== state.run.generation)
        || (connectionWhere?.tokenVersion !== undefined && connectionWhere.tokenVersion !== state.run.connection.tokenVersion)
        || !matchesNumberBound(state.run.egressBytes, where.egressBytes)
        || !matchesNumberBound(state.run.providerRequestCount, where.providerRequestCount)
        || (where.status && !(where.status as { in: string[] }).in.includes(state.run.status))
        || (
          connectionWhere?.retrievalGeneration !== undefined
          && connectionWhere.retrievalGeneration !== state.run.connection.retrievalGeneration
        )
        || (
          connectionWhere?.status
          && !connectionWhere.status.in.includes(state.run.connection.status)
        )
      ) return { count: 0 };
      runUpdateCalls.push(args.data);
      applyRunUpdate(state.run, args.data);
      return { count: 1 };
    }),
  };
  const connectionApi = {
    updateMany: vi.fn(async (args: {
      data: Record<string, unknown>;
      where?: {
        retrievalGeneration?: number;
        status?: { in: string[] };
        tokenVersion?: number;
      };
    }) => {
      const hook = hooks.beforeConnectionUpdateMany;
      hooks.beforeConnectionUpdateMany = null;
      hook?.();
      if (
        args.where?.tokenVersion !== undefined
        && args.where.tokenVersion !== state.run.connection.tokenVersion
      ) return { count: 0 };
      if (
        args.where?.retrievalGeneration !== undefined
        && args.where.retrievalGeneration !== state.run.connection.retrievalGeneration
      ) return { count: 0 };
      if (
        args.where?.status
        && !args.where.status.in.includes(state.run.connection.status)
      ) return { count: 0 };
      Object.assign(state.run.connection, args.data);
      return { count: 1 };
    }),
  };
  const prisma = {
    $transaction: vi.fn(async (operation: (tx: unknown) => Promise<unknown>) => operation({
      $queryRaw: vi.fn().mockResolvedValue([]),
      clinicalRecordConnection: connectionApi,
      clinicalRecordRetrievalRequest: requestApi,
      clinicalRecordRetrievalRun: runApi,
    })),
    clinicalRecordConnection: connectionApi,
    clinicalRecordRetrievalRequest: requestApi,
    clinicalRecordRetrievalRun: runApi,
  };
  mocks.getPrisma.mockReturnValue(prisma);
  mocks.openClinicalConnectionFhirBaseUrl.mockResolvedValue(
    "https://fhir.example.test/FHIR/R4",
  );
  mocks.openClinicalConnectionSecret.mockImplementation(async (input: { field: string }) => {
    if (input.field === "patientId") return "patient-1";
    if (input.field === "accessToken") return "access-token";
    return null;
  });
  mocks.openClinicalPageCursor.mockImplementation(async (input: { value: string }) => {
    const plaintext = cursorPlaintexts.get(input.value);
    if (!plaintext) throw new TypeError("Unknown test cursor.");
    return plaintext;
  });
  let cursorSequence = 0;
  mocks.sealClinicalPageCursor.mockImplementation(async (input: { value: string }) => {
    cursorSequence += 1;
    const cursor = `cursor-${cursorSequence}`;
    cursorPlaintexts.set(cursor, input.value);
    return cursor;
  });
  const tickets = new Map<string, { value: string; runId: string; generation: number; memberId: string }>();
  mocks.sealClinicalDocumentTicket.mockImplementation(async (input: { value: string; runId: string; generation: number; memberId: string }) => {
    const token = `document-${tickets.size}`;
    tickets.set(token, input);
    return token;
  });
  mocks.openClinicalDocumentTicket.mockImplementation(async (input: { value: string; runId: string; generation: number; memberId: string }) => {
    const ticket = tickets.get(input.value);
    if (!ticket || ticket.runId !== input.runId || ticket.generation !== input.generation || ticket.memberId !== input.memberId) {
      throw new TypeError("Unknown test ticket.");
    }
    return ticket.value;
  });
  return { cursorPlaintexts, hooks, runUpdateCalls, state };
}

interface RetrievalRequestRow {
  claimVersion: number;
  claimedAt: Date;
  completedAt: Date | null;
  connectionId: string;
  generation: number;
  id: string;
  memberId: string;
  queryScopeId: string | null;
  requestFingerprint: string;
  reservedBytes: number;
  responseBytes: number | null;
  runId: string;
  sliceId: string | null;
}

function updateRetrievalRequest(
  requests: Map<string, RetrievalRequestRow>,
  args: Record<string, unknown>,
): { count: number } {
  const data = args.data as Record<string, unknown>;
  const where = args.where as {
    claimVersion?: number;
    completedAt?: null;
    id?: string;
    reservedBytes?: number;
    responseBytes?: null | { not: null };
    OR?: { claimedAt?: { lte: Date } }[];
  };
  const row = [...requests.values()].find((candidate) => candidate.id === where.id);
  if (!row) return { count: 0 };
  if (typeof data.responseBytes === "number") {
    const expectsFirstCompletion = where.responseBytes === null;
    if (
      row.claimVersion !== where.claimVersion
      || row.completedAt !== null
      || row.reservedBytes !== where.reservedBytes
      || (expectsFirstCompletion ? row.responseBytes !== null : row.responseBytes === null)
    ) return { count: 0 };
    row.completedAt = data.completedAt as Date;
    if (data.claimVersion && typeof data.claimVersion === "object") {
      row.claimVersion += 1;
    }
    row.reservedBytes = data.reservedBytes as number;
    row.responseBytes = data.responseBytes;
    return { count: 1 };
  }
  if (data.claimVersion && typeof data.claimVersion === "object") {
    const staleBefore = where.OR?.find(clause => clause.claimedAt)?.claimedAt?.lte;
    const completedReplay = row.completedAt !== null && row.reservedBytes === 0;
    const staleClaim = staleBefore !== undefined && row.claimedAt <= staleBefore;
    if (
      row.claimVersion !== where.claimVersion
      || (!completedReplay && !staleClaim)
    ) return { count: 0 };
    row.claimVersion += 1;
    row.claimedAt = data.claimedAt as Date;
    row.completedAt = null;
    row.reservedBytes = data.reservedBytes as number;
    return { count: 1 };
  }
  if (data.claimedAt instanceof Date) {
    if (
      row.claimVersion !== where.claimVersion
      || row.completedAt !== null
      || row.reservedBytes !== where.reservedBytes
    ) return { count: 0 };
    row.claimedAt = data.claimedAt;
    row.completedAt = (data.completedAt as Date | null) ?? null;
    row.reservedBytes = data.reservedBytes as number;
    return { count: 1 };
  }
  return { count: 0 };
}

function buildRun(
  resourceTypes: string[],
  retrievalProtocol: string | null,
) {
  return {
    completedAt: null as Date | null,
    connection: {
      requiresProcessorApprovals: false,
      accessTokenEncrypted: "encrypted-access-token" as string | null,
      accessTokenExpiresAt: null as Date | null,
      fhirBaseHash: sha256Hex("https://fhir.example.test/FHIR/R4"),
      fhirBaseUrlEncrypted: "encrypted-fhir-base-url",
      id: CONNECTION_ID,
      memberId: MEMBER_ID,
      patientIdEncrypted: "encrypted-patient-id",
      providerDirectoryEntryId: "epic-test",
      requestedScopesJson: ["patient/Patient.rs", "patient/Observation.rs"],
      retrievalGeneration: 1,
      sourceSystem: "epic-fhir",
      status: "active",
      tokenVersion: 1,
    },
    createdAt: new Date("2026-07-10T15:00:00.000Z"),
    startedAt: null as Date | null,
    egressBytes: 0,
    generation: 1,
    grantedScopesJson: ["patient/Patient.rs", "patient/Observation.rs"],
    id: RUN_ID,
    lastErrorCode: null as string | null,
    memberId: MEMBER_ID,
    outcomeCountsJson: null as Record<string, unknown> | null,
    pageCount: 0,
    providerRequestCount: 0,
    retrievalPlanJson: retrievalProtocol === "query-slices-v2"
      ? buildEpicBetaRetrievalPlan({
          frozenAt: new Date("2026-07-10T15:00:00.000Z"),
          pageCount: EPIC_BETA_FHIR_PAGE_COUNT,
          resourceTypes,
        })
      : null as Record<string, unknown> | null,
    retrievalProtocol,
    status: "queued",
  };
}

function snapshotRun(run: ReturnType<typeof buildRun>) {
  return { ...run, connection: { ...run.connection } };
}

function applyRunUpdate(run: ReturnType<typeof buildRun>, data: Record<string, unknown>): void {
  for (const key of ["egressBytes", "pageCount", "providerRequestCount"] as const) {
    const operation = data[key];
    if (!operation || typeof operation !== "object") continue;
    if ("increment" in operation) run[key] += (operation as { increment: number }).increment;
    if ("decrement" in operation) run[key] -= (operation as { decrement: number }).decrement;
  }
  for (const [key, value] of Object.entries(data)) {
    if (
      key === "egressBytes"
      || key === "pageCount"
      || key === "providerRequestCount"
      || value === undefined
    ) continue;
    Object.assign(run, { [key]: value });
  }
}

function pageRequest(input: {
  cursor?: string | null;
  requestId: string;
  resourceType: HostedClinicalRecordsFetchPageRequest["resourceType"];
}) {
  const slice = buildEpicBetaRetrievalPlan({ frozenAt: new Date("2026-07-10T15:00:00.000Z"), pageCount: "100", resourceTypes: [input.resourceType] }).slices[0]!;
  return {
    retrievalProtocol: "query-slices-v2" as const,
    queryScopeId: slice.queryScopeId,
    sliceId: slice.sliceId,
    queryFingerprint: slice.queryFingerprint,
    cursor: input.cursor ?? null,
    generation: 1,
    requestId: input.requestId,
    resourceType: input.resourceType,
    runId: RUN_ID,
  };
}

function queryObservationFingerprint(): string {
  return sha256Hex(
    "epic-fhir-r4:Observation:search:patient:category=laboratory:_count=100:v1",
  );
}

function queryObservationPageRequest(
  requestId: string,
  input: { cursor?: string | null } = {},
) {
  return {
    cursor: input.cursor ?? null,
    generation: 1,
    queryFingerprint: queryObservationFingerprint(),
    queryScopeId: "laboratory-observations",
    requestId,
    resourceType: "Observation" as const,
    retrievalProtocol: "query-slices-v2" as const,
    runId: RUN_ID,
    sliceId: "whole",
  };
}

function fhirResponse(value: unknown): Response {
  return Response.json(value, { headers: { "content-type": "application/fhir+json" } });
}

function oversizedFhirResponse(chunkSizes: number[], declaredLength: string): {
  response: Response;
  wasCanceled: () => boolean;
} {
  let canceled = false;
  const chunks = [...chunkSizes];
  const response = new Response(new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true;
    },
    pull(controller) {
      const size = chunks.shift();
      if (size === undefined) return;
      controller.enqueue(new Uint8Array(size));
    },
  }), {
    headers: {
      "Content-Length": declaredLength,
      "Content-Type": "application/fhir+json",
    },
  });
  return { response, wasCanceled: () => canceled };
}

function outcomeCounts(): {
  createdCount: number;
  executableDecisionCount: number;
  fetchedPageCount: number;
  fetchedResourceFamilyCount: number;
  rawFileCount: number;
  retractedCount: number;
  reviewDecisionCount: number;
  skippedExistingCount: number;
  supersededCount: number;
} {
  return {
    createdCount: 0,
    executableDecisionCount: 0,
    fetchedPageCount: 0,
    fetchedResourceFamilyCount: 0,
    rawFileCount: 0,
    retractedCount: 0,
    reviewDecisionCount: 0,
    skippedExistingCount: 0,
    supersededCount: 0,
  };
}

function requestKey(value: { requestFingerprint: string; runId: string }): string {
  return `${value.runId}:${value.requestFingerprint}`;
}

function matchesNumberBound(
  value: number,
  bound: unknown,
): boolean {
  if (!bound || typeof bound !== "object") return true;
  if ("lt" in bound && value >= (bound as { lt: number }).lt) return false;
  if ("lte" in bound && value > (bound as { lte: number }).lte) return false;
  return true;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function deferred<Value>(): {
  promise: Promise<Value>;
  resolve: (value: Value) => void;
} {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((done) => { resolve = done; });
  return { promise, resolve };
}

function outcomeIdentity() {
  return {
    retrievalProtocol: "query-slices-v2" as const,
    retrievalSlices: buildEpicBetaRetrievalPlan({ frozenAt: new Date("2026-07-10T15:00:00.000Z"), pageCount: "100", resourceTypes: ["Patient", "Observation"] }).slices.map(({ queryScopeId, sliceId }) => ({ queryScopeId, sliceId })),
  };
}
