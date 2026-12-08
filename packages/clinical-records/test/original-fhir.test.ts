import { expect, it } from "vitest";
import { clinicalSearchPageComparison, indexOriginalClinicalResources } from "../src/original-fhir.ts";

it("compares complete resource tokens without conflating rounded values, duplicate keys or ordered arrays", () => {
  const subject = (fields: string) => indexOriginalClinicalResources('[{"resourceType":"Observation","id":"one",' + fields + '}]').get("Observation/one");
  expect(subject('"a":1,"b":{"c":true,"x":"y"}') === subject('"b":{"x":"y","c":true},"a":1')).toBe(true);
  expect(subject('"a":12') === subject('"a":12.0000000000000000001')).toBe(false);
  expect(subject('"a":[1,2]') === subject('"a":[2,1]')).toBe(false);
  expect(subject('"a":null') === subject('"a":false')).toBe(false);
  expect(subject('"a":1,"\\u0061":1')).toBeUndefined();
});

it("separates changing search metadata from clinical evidence for retention", () => {
  const page = (token: string, amount: string, extra = "") => `{"resourceType":"Bundle","type":"searchset",
    "id":"${token}","meta":{"lastUpdated":"${token}"},"link":[{"relation":"next","url":"${token}"}],
    "entry":[{"fullUrl":"urn:uuid:00000000-0000-4000-8000-00000000000${token}","resource":{"resourceType":"Observation","id":"sample","value":${amount}${extra}}}]}`;
  expect(clinicalSearchPageComparison(page("1", "12"))).toBe(clinicalSearchPageComparison(page("2", "12")));
  expect(clinicalSearchPageComparison(page("1", "12.00000000000000001"))).not.toBe(clinicalSearchPageComparison(page("2", "12")));
  expect(clinicalSearchPageComparison(page("1", "12", ',"reference":"urn:uuid:00000000-0000-4000-8000-000000000001#part"'))).not.toBe(
    clinicalSearchPageComparison(page("2", "12", ',"reference":"urn:uuid:00000000-0000-4000-8000-000000000001#part"')));
  expect(() => clinicalSearchPageComparison(page("1", "12", ',"value":12'))).toThrow();
});

it("keeps issuer URLs, unidentified resources and resource revisions in search evidence", () => {
  const compare = (url: string, resource: object) => clinicalSearchPageComparison(JSON.stringify({
    resourceType: "Bundle", type: "searchset", entry: [{ fullUrl: url, resource }],
  }));
  const resource = { resourceType: "Basic", id: "entry", meta: { lastUpdated: "2026-01-01" } };
  expect(compare("https://one.example/Basic/entry", resource)).not.toBe(compare("https://two.example/Basic/entry", resource));
  expect(compare("urn:uuid:00000000-0000-4000-8000-000000000001", {})).not.toBe(
    compare("urn:uuid:00000000-0000-4000-8000-000000000002", {}));
  expect(compare("local", resource)).not.toBe(compare("local", { ...resource, meta: { lastUpdated: "2026-01-02" } }));
});

it("ignores the fresh URL a server stamps on its search outcome, but not the outcome itself", () => {
  const page = (uuid: string, outcome: object = { resourceType: "OperationOutcome", issue: [{ severity: "warning", code: "processing", details: { text: "Sample warning" } }] },
    search: object = { mode: "outcome" }, extra: object[] = []) => clinicalSearchPageComparison(JSON.stringify({
    resourceType: "Bundle", type: "searchset", entry: [
      { fullUrl: "https://fhir.example/Observation/kept", resource: { resourceType: "Observation", id: "kept" }, search: { mode: "match" } },
      { fullUrl: `urn:uuid:00000000-0000-4000-8000-00000000000${uuid}`, resource: outcome, search },
      ...extra,
    ],
  }));
  expect(page("1")).toBe(page("2"));
  expect(page("1")).not.toBe(page("2", { resourceType: "OperationOutcome", issue: [{ severity: "warning", code: "processing", details: { text: "Other warning" } }] }));
  // Only a marked search outcome: another entry without an id keeps its URL as its identity.
  expect(page("1", undefined, { mode: "include" })).not.toBe(page("2", undefined, { mode: "include" }));
  // A URL another entry refers to links the two.
  const citing = (uuid: string) => [{ resource: { resourceType: "Basic", id: "citing", subject: { reference: `urn:uuid:00000000-0000-4000-8000-00000000000${uuid}` } } }];
  expect(page("1", undefined, undefined, citing("1"))).not.toBe(page("2", undefined, undefined, citing("2")));
});
