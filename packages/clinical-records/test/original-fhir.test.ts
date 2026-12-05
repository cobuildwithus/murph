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
