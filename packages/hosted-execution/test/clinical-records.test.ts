import { describe, expect, it } from "vitest";

import {
  CLINICAL_FHIR_RESOURCE_TYPES,
  clinicalFhirRetrievalSliceSchema,
} from "@murphai/clinical-records";
import {
  HOSTED_CLINICAL_RECORDS_MAX_RESOURCE_FAMILIES,
  HOSTED_CLINICAL_RECORDS_RECORD_OUTCOME_REQUEST_MAX_BYTES,
  buildHostedExecutionClinicalRecordsSyncRequestedWake,
  hostedClinicalRecordsConnectLinkRequestSchema,
  hostedClinicalRecordsFetchDocumentRequestSchema,
  parseHostedClinicalRecordsFetchDocumentResponse,
  hostedClinicalRecordsFetchPageRequestSchema,
  hostedClinicalRecordsRetrievalSliceSchema,
  parseHostedClinicalRecordsFetchPageResponse,
  parseHostedClinicalRecordsConnectLinkResponse,
  parseHostedClinicalRecordsReadRunResponse,
  parseHostedClinicalRecordsRecordOutcomeRequest,
  parseHostedClinicalRecordsRunDescriptor,
  parseHostedClinicalRecordsSyncRequestedWake,
  clinicalRecordRecipients,
} from "../src/clinical-records.ts";
import {
  HOSTED_CLINICAL_RECORDS_FETCH_PAGE_RESPONSE_MAX_BYTES,
  HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_TICKET_CHARS,
  HOSTED_CLINICAL_RECORDS_MAX_PAGE_DOCUMENTS,
  HOSTED_CLINICAL_RECORDS_MAX_PAGE_BODY_CHARS,
} from "../src/clinical-records-boundary.ts";
import {
  HOSTED_EXECUTION_EVENT_KINDS,
  HOSTED_EXECUTION_WAKE_KINDS,
} from "../src/contracts.ts";
import {
  parseHostedExecutionEvent,
  parseHostedExecutionWake,
} from "../src/parsers.ts";
import {
  HOSTED_MAILBOX_KINDS,
} from "../src/runtime-control.ts";

const HASH = "a".repeat(64);

describe("clinical records hosted execution contracts", () => {
  it("says what OpenAI does in one short line and keeps the notice version members approved", () => {
    // Same purpose, fewer words: a version change would pause every member's hospital imports.
    expect(clinicalRecordRecipients.find(row => row.id === "openai")).toMatchObject({
      kind: "named", name: "OpenAI", version: "2026-11-25",
      purpose: "Organizes your records and answers your questions.",
    });
  });

  it("bounds JSON-escaped pages plus the maximum attachment ticket envelope", () => {
    const descriptor = { parentPageSha256: HASH, resourceType: "DocumentReference", resourceId: "a".repeat(200),
      attachmentIndex: 1_999, ticket: "\u0000".repeat(HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_TICKET_CHARS), errorCode: "a".repeat(80) };
    const descriptorBytes = Buffer.byteLength(JSON.stringify(descriptor));
    // Count exact serialized components without materializing an eighty-MiB test object.
    const fixed = Buffer.byteLength(JSON.stringify({ status: "page", body: "", nextCursor: "a".repeat(2_048),
      pageUrlHash: HASH, documents: [] }));
    const total = fixed + 6 * HOSTED_CLINICAL_RECORDS_MAX_PAGE_BODY_CHARS
      + HOSTED_CLINICAL_RECORDS_MAX_PAGE_DOCUMENTS * descriptorBytes
      + HOSTED_CLINICAL_RECORDS_MAX_PAGE_DOCUMENTS - 1;
    expect(total).toBeLessThanOrEqual(HOSTED_CLINICAL_RECORDS_FETCH_PAGE_RESPONSE_MAX_BYTES);
  });

  it("keeps linked document requests credential-free and bodies separate from FHIR pages", () => {
    const request = { runId: "run-1", generation: 1, ticket: "opaque-ticket" };
    expect(hostedClinicalRecordsFetchDocumentRequestSchema.parse(request)).toEqual(request);
    for (const extra of [{ url: "https://outside.example.test" }, { accessToken: "secret" }, { memberId: "other" }]) {
      expect(() => hostedClinicalRecordsFetchDocumentRequestSchema.parse({ ...request, ...extra })).toThrow();
    }
    const response = { status: "document", contentBase64: "aGk=", mediaType: "text/plain", byteLength: 2, sha256: HASH };
    expect(parseHostedClinicalRecordsFetchDocumentResponse(response)).toEqual(response);
    expect(() => parseHostedClinicalRecordsFetchDocumentResponse({ ...response, byteLength: 21 * 1024 * 1024 })).toThrow();
    expect(parseHostedClinicalRecordsFetchPageResponse({ status: "page", body: "{}", nextCursor: null, documents: [{
      parentPageSha256: HASH, resourceType: "DocumentReference", resourceId: "doc-1", attachmentIndex: 0, ticket: "opaque-ticket",
    }] })).toMatchObject({ documents: [{ resourceId: "doc-1" }] });
  });

  it("accepts only the bounded first-party connect-link shape", () => {
    const claim = `cr_${"a".repeat(32)}`;
    const response = {
      connectUrl: `https://app.example.test/records/connect#clinicalRecordsIntent=${claim}`,
      expiresAt: "2026-07-10T12:15:00.000Z",
      ok: true,
    };

    expect(hostedClinicalRecordsConnectLinkRequestSchema.parse({})).toEqual({});
    expect(hostedClinicalRecordsConnectLinkRequestSchema.parse({
      requestKey: `scheduled_${HASH}`,
    })).toEqual({ requestKey: `scheduled_${HASH}` });
    expect(() => hostedClinicalRecordsConnectLinkRequestSchema.parse({
      requestKey: `ain_${"b".repeat(32)}`,
    })).toThrow();

    expect(parseHostedClinicalRecordsConnectLinkResponse(response)).toEqual(response);
    expect(parseHostedClinicalRecordsConnectLinkResponse({
      connectUrl:
        "https://app.example.test/records/connect?launch=clinical-records",
      expiresAt: null,
      ok: true,
    })).toMatchObject({ expiresAt: null, ok: true });
    expect(parseHostedClinicalRecordsConnectLinkResponse({
      ...response,
      connectUrl: `http://127.0.0.1:3000/records/connect#clinicalRecordsIntent=${claim}`,
    })).toMatchObject({ ok: true });

    for (const connectUrl of [
      `ftp://app.example.test/records/connect#clinicalRecordsIntent=${claim}`,
      `http://app.example.test/records/connect#clinicalRecordsIntent=${claim}`,
      `https://app.example.test/settings#clinicalRecordsIntent=${claim}`,
      `https://app.example.test/records/connect?claim=${claim}#clinicalRecordsIntent=${claim}`,
      "https://app.example.test/records/connect?launch=other",
      "https://app.example.test/records/connect?launch=clinical-records&memberId=other",
      "https://app.example.test/records/connect#clinicalRecordsIntent=invalid",
      `https://app.example.test/records/connect#clinicalRecords%49ntent=${claim}`,
      `https://app.example.test/records/connect#clinicalRecordsIntent=${claim}&memberId=other`,
    ]) {
      expect(() => parseHostedClinicalRecordsConnectLinkResponse({
        ...response,
        connectUrl,
      })).toThrow("Hosted clinical records connect URL is invalid");
    }
    expect(() => parseHostedClinicalRecordsConnectLinkResponse({
      ...response,
      accessToken: "not-allowed",
    })).toThrow();
  });

  it("round-trips the pointer-only system wake through active runtime routing", () => {
    const wake = buildHostedExecutionClinicalRecordsSyncRequestedWake({
      eventId: "clinical-sync-1",
      generation: 2,
      occurredAt: "2026-07-10T12:00:00.000Z",
      runId: "clinical_run_1",
      userId: "member_1",
    });

    expect(parseHostedClinicalRecordsSyncRequestedWake(wake)).toEqual(wake);
    expect(parseHostedExecutionWake(wake)).toEqual(wake);
    expect(parseHostedExecutionEvent({
      generation: 2,
      kind: "clinical-records.sync-requested",
      runId: "clinical_run_1",
      userId: "member_1",
    })).toEqual({
      generation: 2,
      kind: "clinical-records.sync-requested",
      runId: "clinical_run_1",
      userId: "member_1",
    });
    expect(HOSTED_EXECUTION_EVENT_KINDS).toContain("clinical-records.sync-requested");
    expect(HOSTED_EXECUTION_WAKE_KINDS).toContain("clinical-records.sync-requested");
    expect(HOSTED_MAILBOX_KINDS).toContain("clinical-records.sync-requested");
  });

  it("rejects credential and raw-record fields from the wake envelope", () => {
    expect(() => parseHostedExecutionWake({
      accessToken: "not-allowed",
      eventId: "clinical-sync-1",
      generation: 1,
      kind: "clinical-records.sync-requested",
      occurredAt: "2026-07-10T12:00:00.000Z",
      runId: "clinical_run_1",
      userId: "member_1",
    })).toThrow();
    expect(() => parseHostedExecutionEvent({
      generation: 0,
      kind: "clinical-records.sync-requested",
      runId: "clinical_run_1",
      userId: "member_1",
    })).toThrow(/positive safe integer/u);
    expect(() => parseHostedExecutionEvent({
      generation: 1,
      kind: "clinical-records.sync-requested",
      runId: "https://ehr.example.test/fhir/Patient/1",
      userId: "member_1",
    })).toThrow();
  });

  it("parses a bounded retrieval descriptor without provider credentials or URLs", () => {
    const descriptor = {
      connectionId: "connection_1",
      fetchedAt: "2026-07-10T12:00:00.000Z",
      fhirBaseUrlHash: HASH,
      generation: 1,
      grantedScopes: ["patient/*.read"],
      patientIdHash: HASH,
      requestedScopes: ["patient/*.read"],
      retrievalJobId: "job_1",
      retrievalProtocol: "query-slices-v2",
      retrievalSlices: [{
        queryScopeId: "observations",
        sliceId: "whole",
        coverage: "bounded-window",
        from: "2025-07-10T12:00:00.000Z",
        queryFingerprint: HASH,
        resourceType: "Observation",
        to: "2026-07-10T12:00:00.000Z",
      }],
      runId: "clinical_run_1",
      sourceSystem: "epic-fhir",
    };

    expect(parseHostedClinicalRecordsRunDescriptor(descriptor)).toMatchObject({
      generation: 1,
      runId: "clinical_run_1",
      sourceSystem: "epic-fhir",
    });
    expect(() => parseHostedClinicalRecordsRunDescriptor({
      ...descriptor,
      retrievalProtocol: "query-slices-v2",
      retrievalSlices: [{
        queryScopeId: "observations",
        sliceId: "whole",
        coverage: "whole-family",
        queryFingerprint: HASH,
        resourceType: "UnsupportedResource",
      }],
    })).toThrow();
    expect(() => parseHostedClinicalRecordsRunDescriptor({
      ...descriptor,
      sourceSystem: "unsupported-fhir",
    })).toThrow();
    // Oracle Health runs reuse this contract unchanged; no runtime release is needed.
    expect(parseHostedClinicalRecordsReadRunResponse({ status: "ready", run: {
      ...descriptor, sourceSystem: "cerner-fhir", providerDirectoryEntryId: "oracle-0123456789abcdef0123",
    } })).toMatchObject({ status: "ready", run: { sourceSystem: "cerner-fhir" } });
  });

  it("parses query-aware descriptors and requires page requests to name the slice", () => {
    const descriptor = {
      connectionId: "connection_1",
      fetchedAt: "2026-07-10T12:00:00.000Z",
      fhirBaseUrlHash: HASH,
      generation: 1,
      grantedScopes: ["patient/Observation.read"],
      patientIdHash: HASH,
      requestedScopes: ["patient/Observation.read"],
      retrievalJobId: "job_1",
      retrievalProtocol: "query-slices-v2",
      retrievalSlices: ["observation-labs", "observation-vitals"].map((queryScopeId, index) => ({
        coverage: "whole-family",
        queryFingerprint: String(index + 1).repeat(64),
        queryScopeId,
        resourceType: "Observation",
        sliceId: "whole",
      })),
      runId: "clinical_run_1",
      sourceSystem: "epic-fhir",
    };
    expect(parseHostedClinicalRecordsRunDescriptor(descriptor)).toEqual(descriptor);
    expect(hostedClinicalRecordsFetchPageRequestSchema.parse({
      cursor: null,
      generation: 1,
      queryFingerprint: "2".repeat(64),
      queryScopeId: "observation-vitals",
      requestId: "request_1",
      resourceType: "Observation",
      retrievalProtocol: "query-slices-v2",
      runId: "clinical_run_1",
      sliceId: "whole",
    })).toMatchObject({ queryScopeId: "observation-vitals" });
    expect(hostedClinicalRecordsFetchPageRequestSchema.parse({
      cursor: null,
      generation: 1,
      queryScopeId: "observation-vitals",
      queryFingerprint: "2".repeat(64),
      requestId: "request_from_prior_runner",
      resourceType: "Observation",
      retrievalProtocol: "query-slices-v2",
      runId: "clinical_run_1",
      sliceId: "whole",
    })).toMatchObject({
      queryScopeId: "observation-vitals",
      sliceId: "whole",
    });
    expect(() => hostedClinicalRecordsFetchPageRequestSchema.parse({
      cursor: null,
      generation: 1,
      requestId: "request_1",
      resourceType: "Observation",
      retrievalProtocol: "query-slices-v2",
      runId: "clinical_run_1",
    })).toThrow();
  });

  it("reuses canonical clinical domain validation at the hosted boundary", () => {
    expect(hostedClinicalRecordsRetrievalSliceSchema)
      .toBe(clinicalFhirRetrievalSliceSchema);
    expect(HOSTED_CLINICAL_RECORDS_MAX_RESOURCE_FAMILIES)
      .toBe(CLINICAL_FHIR_RESOURCE_TYPES.length);

    const descriptor = {
      connectionId: "connection_1",
      fetchedAt: "2026-07-10T12:00:00.000Z",
      fhirBaseUrlHash: HASH,
      generation: 1,
      grantedScopes: ["patient/*.read"],
      patientIdHash: HASH,
      requestedScopes: ["patient/*.read"],
      retrievalJobId: "job_1",
      retrievalProtocol: "query-slices-v2",
      retrievalSlices: [{
        queryScopeId: "observations",
        sliceId: "whole",
        coverage: "whole-family",
        queryFingerprint: HASH,
        resourceType: "Observation",
      }],
      runId: "clinical_run_1",
      sourceSystem: "epic-fhir",
    };

    expect(() => parseHostedClinicalRecordsRunDescriptor({
      ...descriptor,
      sourceSystem: "unsupported-fhir",
    })).toThrow();
    expect(() => parseHostedClinicalRecordsRunDescriptor({
      ...descriptor,
      retrievalProtocol: "query-slices-v2",
      retrievalSlices: [{
        ...descriptor.retrievalSlices[0],
        resourceType: "Medication",
      }],
    })).toThrow();
    expect(() => parseHostedClinicalRecordsRunDescriptor({
      ...descriptor,
      fetchedAt: "2026-02-30T12:00:00.000Z",
    })).toThrow();
  });

  it("fails closed on extra run fields and malformed fetch responses", () => {
    expect(() => parseHostedClinicalRecordsRunDescriptor({
      accessToken: "not-allowed",
      connectionId: "connection_1",
      fetchedAt: "2026-07-10T12:00:00.000Z",
      fhirBaseUrlHash: HASH,
      generation: 1,
      grantedScopes: [],
      patientIdHash: HASH,
      requestedScopes: [],
      retrievalJobId: "job_1",
      retrievalProtocol: "query-slices-v2",
      retrievalSlices: [{
        queryScopeId: "observations",
        sliceId: "whole",
        coverage: "whole-family",
        queryFingerprint: HASH,
        resourceType: "Patient",
      }],
      runId: "clinical_run_1",
      sourceSystem: "epic-fhir",
    })).toThrow();

    expect(() => parseHostedClinicalRecordsFetchPageResponse({
      body: "{}",
      nextCursor: null,
      rawUrl: "not-allowed",
      status: "page",
    })).toThrow();
  });

  it("distinguishes ready runs from retryable and terminal pointer misses", () => {
    expect(parseHostedClinicalRecordsReadRunResponse({
      errorCode: "stale_generation",
      retryable: false,
      status: "unavailable",
    })).toEqual({
      errorCode: "stale_generation",
      retryable: false,
      status: "unavailable",
    });
    expect(() => parseHostedClinicalRecordsReadRunResponse({
      accessToken: "not-allowed",
      errorCode: "temporarily_unavailable",
      retryable: true,
      status: "unavailable",
    })).toThrow();
  });

  it("parses a bounded durable outcome and rejects extra or oversized fields", () => {
    const request = {
      retrievalProtocol: "query-slices-v2",
      retrievalSlices: [{ queryScopeId: "laboratory-observations", sliceId: "whole" }],
      counts: {
        createdCount: 1,
        executableDecisionCount: 1,
        fetchedPageCount: 2,
        fetchedResourceFamilyCount: 1,
        rawFileCount: 3,
        retractedCount: 0,
        reviewDecisionCount: 0,
        skippedExistingCount: 0,
        supersededCount: 0,
      },
      generation: 1,
      runId: "clinical_run_1",
      status: "completed",
    };

    expect(parseHostedClinicalRecordsRecordOutcomeRequest(request)).toEqual(request);
    expect(() => parseHostedClinicalRecordsRecordOutcomeRequest({
      ...request,
      rawClinicalData: "not-allowed",
    })).toThrow("unsupported field");
    expect(() => parseHostedClinicalRecordsRecordOutcomeRequest({
      ...request,
      counts: {
        ...request.counts,
        rawFileCount: 1_000_001,
      },
    })).toThrow("count is invalid");

    expect(parseHostedClinicalRecordsRecordOutcomeRequest({
      ...request,
      retrievalProtocol: "query-slices-v2",
      retrievalSlices: [{
        queryScopeId: "laboratory-observations",
        sliceId: "whole",
      }],
    })).toMatchObject({
      retrievalProtocol: "query-slices-v2",
      retrievalSlices: [{
        queryScopeId: "laboratory-observations",
        sliceId: "whole",
      }],
    });
    expect(() => parseHostedClinicalRecordsRecordOutcomeRequest({
      ...request,
      retrievalSlices: undefined,
    })).toThrow("retrieval identity is invalid");
    expect(() => parseHostedClinicalRecordsRecordOutcomeRequest({
      ...request,
      retrievalProtocol: undefined,
    })).toThrow("retrieval identity is invalid");

    const maximumQueryOutcome = {
      ...request,
      retrievalProtocol: "query-slices-v2",
      retrievalSlices: Array.from({ length: 80 }, (_, index) => ({
        queryScopeId: `q${String(index).padStart(2, "0")}_${"a".repeat(116)}`,
        sliceId: `s${String(index).padStart(2, "0")}_${"b".repeat(116)}`,
      })),
    };
    const maximumQueryOutcomeBytes = Buffer.byteLength(
      JSON.stringify(maximumQueryOutcome),
      "utf8",
    );
    expect(maximumQueryOutcomeBytes).toBeGreaterThan(8 * 1_024);
    expect(maximumQueryOutcomeBytes).toBeLessThan(
      HOSTED_CLINICAL_RECORDS_RECORD_OUTCOME_REQUEST_MAX_BYTES,
    );
    expect(
      parseHostedClinicalRecordsRecordOutcomeRequest(maximumQueryOutcome)
        .retrievalSlices,
    ).toHaveLength(80);
  });
});
