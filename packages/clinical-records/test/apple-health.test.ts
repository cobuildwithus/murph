import { describe, expect, it } from "vitest";
import { hashClinicalFhirBaseUrl, hashClinicalFhirPatientId } from "@murphai/clinical-records";
import {
  APPLE_HEALTH_CLINICAL_BODY_BYTES, APPLE_HEALTH_CLINICAL_RESOURCE_BYTES, parseAppleHealthClinicalBatch,
} from "@murphai/clinical-records/apple-health";

const base = "https://chart.example.test/r4";
const batch = {
  enrollmentId: "09dc3d4e-d491-48a8-807c-1547da3510bd",
  schemaVersion: 1, batchId: "88cd780a-76e6-460b-8fb1-dcfa9cb470f3", clinicalType: "labResultRecord",
  chart: { sourceBundleHash: "c".repeat(64), fhirBaseUrlHash: hashClinicalFhirBaseUrl(base), patientIdHash: hashClinicalFhirPatientId("chart-7") },
};
const revision = "2024-03-10T14:00:00Z";
const resource = { resourceType: "Observation", id: "result-8", subject: { reference: "Patient/chart-7" }, meta: { lastUpdated: revision } };
const row = (value: unknown) => ({ release: "R4", resourceJson: JSON.stringify(value) });
const decode = (records: unknown[], overrides: Record<string, unknown> = {}) =>
  parseAppleHealthClinicalBatch(Buffer.from(JSON.stringify({ ...batch, records, ...overrides })));

describe("Apple Health clinical wire v1", () => {
  it("preserves the supplied R4 JSON and counts releases separately, including an all-legacy batch", () => {
    const content = JSON.stringify({ ...resource, subject: { reference: `${base}/Patient/chart-7` } }, null, 2);
    const result = decode([{ release: "R4", resourceJson: content }, { release: "DSTU2" }, { release: "unknown" }]);
    expect(result.resources).toEqual([{ resourceType: "Observation", content }]);
    expect(result.skipped).toEqual({ dstu2: 1, unknownRelease: 1, unorderableRevision: 0 });
    expect(decode([{ release: "DSTU2" }], { chart: undefined }).resources).toEqual([]);
    expect(decode([row({ ...resource, meta: {} })]).skipped.unorderableRevision).toBe(1);
  });

  it.each([
    [[], {}],
    [[row(resource)], { schemaVersion: 2 }],
    [[row(resource)], { memberId: "member-fixture" }],
    [[row(resource)], { batchId: "../elsewhere" }],
    [[row(resource)], { enrollmentId: undefined }],
    [[row(resource)], { chart: undefined }],
    [[row(resource)], { chart: { ...batch.chart, sourceURL: base } }],
    [[row(resource)], { clinicalType: "procedureRecord" }],
    [[row(resource)], { clinicalType: "coverageRecord" }],
    [[{ ...row(resource), startDate: revision }], {}],
    [[{ ...row(resource), endDate: revision }], {}],
    [[{ ...row(resource), release: "DSTU2" }], {}],
    [[{ release: "R5" }], {}],
    [[{ release: "R4", resourceJson: "{bad" }], {}],
    [[row([resource])], {}],
    [[row({ resourceType: "Bundle", entry: [{ resource }] })], {}],
    [[row({ ...resource, id: undefined })], {}],
    [[row({ ...resource, subject: {} })], {}],
    [[row({ ...resource, patient: { reference: "Patient/other" } })], {}],
    [[row({ ...resource, subject: { reference: "https://other.example.test/r4/Patient/chart-7" } })], {}],
    [[row({ ...resource, subject: { reference: `${base}/Patient/chart-7` } })], { chart: { ...batch.chart, fhirBaseUrlHash: undefined } }],
    [[row({ ...resource, subject: { reference: "Patient/chart-7?x=1" } })], {}],
    [[row({ ...resource, subject: { reference: "http://chart.example.test/r4/Patient/chart-7" } })],
      { chart: { ...batch.chart, fhirBaseUrlHash: hashClinicalFhirBaseUrl("http://chart.example.test/r4") } }],
  ] as Array<[unknown[], Record<string, unknown>]>)("rejects invalid envelope or chart binding %#", (records, fields) => {
    expect(() => decode(records, fields)).toThrow(/^INVALID_BATCH$/);
  });

  it("enforces count, depth, UTF-8 encoding and exact byte limits", () => {
    const marker = { release: "DSTU2" };
    expect(decode(Array(50).fill(marker)).skipped.dstu2).toBe(50);
    expect(() => decode(Array(51).fill(marker))).toThrow("INVALID_BATCH");
    expect(() => parseAppleHealthClinicalBatch(Uint8Array.of(0xff))).toThrow("INVALID_BATCH");
    const padded = (text: string, limit: number) => text + " ".repeat(limit - Buffer.byteLength(text));
    const body = padded(JSON.stringify({ ...batch, records: [marker] }), APPLE_HEALTH_CLINICAL_BODY_BYTES);
    expect(parseAppleHealthClinicalBatch(Buffer.from(body)).skipped.dstu2).toBe(1);
    expect(() => parseAppleHealthClinicalBatch(Buffer.from(body + " "))).toThrow("BODY_TOO_LARGE");
    const content = padded(JSON.stringify({ ...resource, note: "µ" }), APPLE_HEALTH_CLINICAL_RESOURCE_BYTES);
    expect(decode([{ release: "R4", resourceJson: content }]).resources).toHaveLength(1);
    expect(() => decode([{ release: "R4", resourceJson: content + " " }])).toThrow("RESOURCE_TOO_LARGE");
    const nested = "[".repeat(70) + "0" + "]".repeat(70);
    expect(() => decode([row({ ...resource, extension: JSON.parse(nested) })])).toThrow("INVALID_BATCH");
  });
});
