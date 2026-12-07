import { expect, it } from "vitest";
import {
  clinicalBoundedWindowEntries,
  clinicalSearchPageComparison,
  indexClinicalSearchEntries,
  indexOriginalClinicalResources,
} from "../src/original-fhir.ts";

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

it("accepts clean bounded-window searchsets and matches keeper search entries with identical normalized envelopes", () => {
  const windowJson = JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    id: "window-bundle-1",
    meta: { lastUpdated: "2026-12-03T01:00:00Z" },
    link: [{ relation: "self", url: "https://ehr.example.test/fhir/Observation?date=ge2026-11-26" }],
    total: 1,
    entry: [
      {
        fullUrl: "urn:uuid:11111111-1111-4111-8111-111111111111",
        search: { mode: "match" },
        resource: { resourceType: "Observation", id: "obs-1", valueQuantity: { value: 12 } },
      },
    ],
  });
  const keeperJson = JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    id: "whole-bundle-7",
    meta: { lastUpdated: "2026-12-07T01:00:00Z" },
    link: [{ relation: "self", url: "https://ehr.example.test/fhir/Observation" }],
    total: 2,
    entry: [
      {
        fullUrl: "urn:uuid:22222222-2222-4222-8222-222222222222",
        search: { mode: "match" },
        resource: { resourceType: "Observation", id: "obs-1", valueQuantity: { value: 12 } },
      },
      {
        resource: { resourceType: "OperationOutcome", issue: [{ severity: "information", code: "informational" }] },
      },
    ],
  });
  const windowEntries = clinicalBoundedWindowEntries(windowJson);
  const keeperEntries = indexClinicalSearchEntries(keeperJson);
  expect(windowEntries).not.toBeNull();
  expect(keeperEntries).not.toBeNull();
  expect(windowEntries!.get("Observation/obs-1")).toBe(keeperEntries!.get("Observation/obs-1"));

  // Empty searchset bundles with absent or zero total return an empty map; non-zero total fails closed.
  expect(clinicalBoundedWindowEntries('{"resourceType":"Bundle","type":"searchset","total":0,"entry":[]}')?.size).toBe(0);
  expect(clinicalBoundedWindowEntries('{"resourceType":"Bundle","type":"searchset"}')?.size).toBe(0);
  expect(clinicalBoundedWindowEntries('{"resourceType":"Bundle","type":"searchset","total":2,"entry":[]}')).toBeNull();
  expect(clinicalBoundedWindowEntries('{"resourceType":"Bundle","type":"searchset","total":1}')).toBeNull();
});

it("rejects unidentified, duplicate, ambiguous, OperationOutcome, extension, and fullUrl/numeric-lexeme drift in bounded windows", () => {
  // Unidentified resource
  expect(clinicalBoundedWindowEntries(JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    entry: [{ resource: { resourceType: "Observation" } }],
  }))).toBeNull();

  // Duplicate Type/id identity
  const dup = JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    entry: [
      { resource: { resourceType: "Observation", id: "dup-1", status: "final" } },
      { resource: { resourceType: "Observation", id: "dup-1", status: "amended" } },
    ],
  });
  expect(clinicalBoundedWindowEntries(dup)).toBeNull();
  expect(indexClinicalSearchEntries(dup)?.get("Observation/dup-1")).toBeNull();

  // Ambiguous JSON (duplicate keys)
  expect(clinicalBoundedWindowEntries('{"resourceType":"Bundle","type":"searchset","entry":[{"resource":{"resourceType":"Observation","id":"a","v":1,"\\u0076":2}}]}')).toBeNull();

  // OperationOutcome in bounded window
  expect(clinicalBoundedWindowEntries(JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    entry: [{ resource: { resourceType: "OperationOutcome", id: "oo-1", issue: [] } }],
  }))).toBeNull();

  // Bundle extension or unexpected meta/link field
  expect(clinicalBoundedWindowEntries(JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    extension: [{ url: "https://example.test/ext", valueString: "x" }],
    entry: [],
  }))).toBeNull();
  expect(clinicalBoundedWindowEntries(JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    meta: { lastUpdated: "2026-12-03T01:00:00Z", profile: ["https://example.test/p"] },
    entry: [],
  }))).toBeNull();
  expect(clinicalBoundedWindowEntries(JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    link: [{ relation: "previous", url: "https://ehr.example.test/prev" }],
    entry: [],
  }))).toBeNull();

  // Issuer fullUrl and numeric lexeme differences are preserved so window != keeper
  const issuerA = clinicalBoundedWindowEntries(
    '{"resourceType":"Bundle","type":"searchset","entry":[{"fullUrl":"https://one.example/Observation/o1","resource":{"resourceType":"Observation","id":"o1","v":12}}]}',
  );
  const issuerB = indexClinicalSearchEntries(
    '{"resourceType":"Bundle","type":"searchset","entry":[{"fullUrl":"https://two.example/Observation/o1","resource":{"resourceType":"Observation","id":"o1","v":12}}]}',
  );
  const lexemeB = indexClinicalSearchEntries(
    '{"resourceType":"Bundle","type":"searchset","entry":[{"fullUrl":"https://one.example/Observation/o1","resource":{"resourceType":"Observation","id":"o1","v":12.0}}]}',
  );
  expect(issuerA!.get("Observation/o1")).not.toBe(issuerB!.get("Observation/o1"));
  expect(issuerA!.get("Observation/o1")).not.toBe(lexemeB!.get("Observation/o1"));
});
