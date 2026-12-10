import { expect, it } from "vitest";
import {
  clinicalSearchPageComparison,
  compareClinicalSearchPage,
  extractEpicSmokingPeriodEndStamp,
  indexClinicalResourcesForComparison,
  indexOriginalClinicalResources,
  sameClinicalComparisonResource,
  sameClinicalSearchPage,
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

it("compares retrieval-dated Epic social-history smoking-status effectivePeriod.end stamps pairwise without weakening real edits", () => {
  const smoking = (overrides: Record<string, unknown> = {}) => ({
    resourceType: "Observation",
    id: "obs-smoking-1",
    status: "final",
    category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "social-history", display: "Social History" }] }],
    code: { coding: [{ system: "http://loinc.org", code: "72166-2", display: "Tobacco smoking status" }], text: "Smoking History" },
    subject: { reference: "Patient/synthetic-patient" },
    effectivePeriod: { start: "2024-10-25", end: "2026-12-07" },
    issued: "2024-10-25T04:00:00Z",
    valueCodeableConcept: { text: "Never" },
    ...overrides,
  });
  const wrap = (resource: Record<string, unknown>) => JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    entry: [{ resource }],
  });
  const compareResources = (
    earlierJson: string,
    earlierOpts: { fetchedAt: string; sourceSystem: string },
    laterJson: string,
    laterOpts: { fetchedAt: string; sourceSystem: string },
  ) => {
    const a = indexClinicalResourcesForComparison(earlierJson, { ...earlierOpts, excludeMeta: true }).get("Observation/obs-smoking-1");
    const b = indexClinicalResourcesForComparison(laterJson, { ...laterOpts, excludeMeta: true }).get("Observation/obs-smoking-1");
    return Boolean(a && b && sameClinicalComparisonResource(a, b));
  };

  const day1 = smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-12-07" } });
  const day2 = smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-12-08" } });
  const day1Fetched = "2026-12-08T01:15:00.000Z";
  const day2Fetched = "2026-12-09T01:15:00.000Z";
  const epic1 = { fetchedAt: day1Fetched, sourceSystem: "epic-fhir" };
  const epic2 = { fetchedAt: day2Fetched, sourceSystem: "epic-fhir" };

  // Forward Epic retrieval-date progression matches across both page and resource helpers.
  expect(sameClinicalSearchPage({ text: wrap(day1), ...epic1 }, { text: wrap(day2), ...epic2 })).toBe(true);
  expect(compareResources(wrap(day1), epic1, wrap(day2), epic2)).toBe(true);

  // Unchanged identical bytes STILL match even 10 days later (never falsely unequal once outside +/-1d).
  expect(sameClinicalSearchPage(
    { text: wrap(day1), ...epic1 },
    { text: wrap(day1), fetchedAt: "2026-12-20T01:15:00.000Z", sourceSystem: "epic-fhir" },
  )).toBe(true);
  expect(compareResources(
    wrap(day1), epic1,
    wrap(day1), { fetchedAt: "2026-12-20T01:15:00.000Z", sourceSystem: "epic-fhir" },
  )).toBe(true);

  // indexOriginalClinicalResources stays valid verbatim JSON for binding and presentation callers.
  const rawCanonical = indexOriginalClinicalResources(wrap(day2)).get("Observation/obs-smoking-1");
  expect(JSON.parse(rawCanonical!)).toMatchObject({ effectivePeriod: { end: "2026-12-08" } });

  // 1. Non-Epic providers never receive the Epic exception.
  expect(sameClinicalSearchPage(
    { text: wrap(day1), fetchedAt: day1Fetched, sourceSystem: "cerner-fhir" },
    { text: wrap(day2), fetchedAt: day2Fetched, sourceSystem: "cerner-fhir" },
  )).toBe(false);
  expect(compareResources(
    wrap(day1), { fetchedAt: day1Fetched, sourceSystem: "generic-smart-fhir" },
    wrap(day2), { fetchedAt: day2Fetched, sourceSystem: "generic-smart-fhir" },
  )).toBe(false);

  // 2. Category coding missing explicit observation-category system is rejected.
  const missingCategorySystem = (end: string) => smoking({
    category: [{ coding: [{ code: "social-history" }] }],
    effectivePeriod: { start: "2024-10-25", end },
  });
  expect(compareResources(wrap(missingCategorySystem("2026-12-07")), epic1, wrap(missingCategorySystem("2026-12-08")), epic2)).toBe(false);

  // 3. Backward end movement (genuine stop-date correction) and multi-day jumps are rejected.
  expect(compareResources(
    wrap(smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-03-15" } })),
    { fetchedAt: "2026-03-15T12:00:00.000Z", sourceSystem: "epic-fhir" },
    wrap(smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-03-14" } })),
    { fetchedAt: "2026-03-15T18:00:00.000Z", sourceSystem: "epic-fhir" },
  )).toBe(false);
  expect(sameClinicalSearchPage(
    { text: wrap(smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-03-14" } })), fetchedAt: "2026-03-15T01:00:00.000Z", sourceSystem: "epic-fhir" },
    { text: wrap(smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-03-16" } })), fetchedAt: "2026-03-15T02:00:00.000Z", sourceSystem: "epic-fhir" },
  )).toBe(false);

  // 4. Same fetchedAt with different eligible ends never matches.
  expect(compareResources(wrap(day1), epic2, wrap(day2), epic2)).toBe(false);

  // 5. Historical closed end (>1 day before fetchedAt), timestamped end, unstamped period, meta.lastUpdated, non-72166-2, and value change differ.
  expect(compareResources(wrap(day1), epic1, wrap(day2), { fetchedAt: "2026-12-12T01:15:00.000Z", sourceSystem: "epic-fhir" })).toBe(false);
  expect(compareResources(wrap(day1), epic1, wrap(smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-12-08T12:00:00Z" } })), epic2)).toBe(false);
  expect(compareResources(wrap(day1), epic1, wrap(smoking({ effectivePeriod: { start: "2024-10-25" } })), epic2)).toBe(false);
  expect(compareResources(
    wrap(smoking({ meta: { lastUpdated: "2026-12-07T00:00:00Z" }, effectivePeriod: { start: "2024-10-25", end: "2026-12-07" } })), epic1,
    wrap(smoking({ meta: { lastUpdated: "2026-12-08T00:00:00Z" }, effectivePeriod: { start: "2024-10-25", end: "2026-12-08" } })), epic2,
  )).toBe(false);
  const alcohol = (end: string) => smoking({
    code: { coding: [{ system: "http://loinc.org", code: "11331-6", display: "History of Alcohol use" }] },
    effectivePeriod: { start: "2024-10-25", end },
  });
  expect(compareResources(wrap(alcohol("2026-12-07")), epic1, wrap(alcohol("2026-12-08")), epic2)).toBe(false);
  expect(compareResources(wrap(day1), epic1, wrap(smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-12-08" }, valueCodeableConcept: { text: "Former" } })), epic2)).toBe(false);

  // 6. High-precision numeric token changes are preserved alongside a moving end.
  const precise = (end: string, rawNum: string) =>
    wrap(smoking({ effectivePeriod: { start: "2024-10-25", end }, valueQuantity: { value: 1 } })).replace('"value":1', `"value":${rawNum}`);
  expect(compareResources(precise("2026-12-07", "1.0000000000000001"), epic1, precise("2026-12-08", "1.0000000000000002"), epic2)).toBe(false);

  // 7. Stated local calendar day for start (positive/negative offsets) and years 0001-0099.
  expect(extractEpicSmokingPeriodEndStamp(
    JSON.stringify(smoking({ effectivePeriod: { start: "2032-03-15T00:30:00+09:00", end: "2032-03-15" } })),
    { fetchedAt: "2032-03-15T12:00:00.000Z", sourceSystem: "epic-fhir" },
  )).toBeNull();
  expect(extractEpicSmokingPeriodEndStamp(
    JSON.stringify(smoking({ effectivePeriod: { start: "2032-03-14T23:30:00-05:00", end: "2032-03-15" } })),
    { fetchedAt: "2032-03-15T12:00:00.000Z", sourceSystem: "epic-fhir" },
  )).not.toBeNull();
  expect(extractEpicSmokingPeriodEndStamp(
    JSON.stringify(smoking({ effectivePeriod: { start: "0050-03-01", end: "2026-12-08" } })),
    epic2,
  )).not.toBeNull();

  // 8. extractEpicSmokingPeriodEndStamp refuses member-added meta in observation note JSON.
  expect(extractEpicSmokingPeriodEndStamp(
    JSON.stringify(smoking({ meta: { tag: [{ code: "member-note" }] }, effectivePeriod: { start: "2024-10-25", end: "2026-12-08" } })),
    epic2,
  )).toBeNull();

  // 9. Prior elided smoking end prevents a subsequent backward correction from being elided against the stored page.
  const jun10 = wrap(smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-06-10" } }));
  const jun12 = wrap(smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-06-12" } }));
  const jun11 = wrap(smoking({ effectivePeriod: { start: "2024-10-25", end: "2026-06-11" } }));
  const elided = compareClinicalSearchPage(
    { text: jun10, fetchedAt: "2026-06-10T23:00:00.000Z", sourceSystem: "epic-fhir" },
    { text: jun12, fetchedAt: "2026-06-12T01:00:00.000Z", sourceSystem: "epic-fhir" },
  );
  expect(elided.matched).toBe(true);
  expect(elided.observedSmokingEnds?.["Observation/obs-smoking-1"]).toEqual({ end: "2026-06-12", fetchedAt: "2026-06-12T01:00:00.000Z" });
  expect(compareClinicalSearchPage(
    { text: jun10, fetchedAt: "2026-06-10T23:00:00.000Z", sourceSystem: "epic-fhir" },
    { text: jun11, fetchedAt: "2026-06-12T02:00:00.000Z", sourceSystem: "epic-fhir" },
    elided.observedSmokingEnds,
  ).matched).toBe(false);
  expect(compareClinicalSearchPage(
    { text: jun10, fetchedAt: "2026-06-10T23:00:00.000Z", sourceSystem: "epic-fhir" },
    { text: jun10, fetchedAt: "2026-06-12T02:00:00.000Z", sourceSystem: "epic-fhir" },
    elided.observedSmokingEnds,
  ).matched).toBe(false);
  expect(compareClinicalSearchPage(
    { text: jun10, fetchedAt: "2026-06-10T23:00:00.000Z", sourceSystem: "epic-fhir" },
    { text: jun12, fetchedAt: "2026-06-12T06:00:00.000Z", sourceSystem: "epic-fhir" },
    elided.observedSmokingEnds,
  ).matched).toBe(true);

  // 10. One over-nested resource (>80 levels) maps to null without invalidating shallow siblings on the same page.
  let nested: Record<string, unknown> = { leaf: "x" };
  for (let depth = 0; depth < 85; depth++) nested = { extension: [nested] };
  const mixedBundle = JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    entry: [
      { resource: day1 },
      { resource: { resourceType: "Observation", id: "obs-deep", status: "final", extension: [nested] } },
    ],
  });
  const mixedIndex = indexClinicalResourcesForComparison(mixedBundle, { ...epic1, excludeMeta: true });
  expect(mixedIndex.get("Observation/obs-smoking-1")).not.toBeNull();
  expect(mixedIndex.get("Observation/obs-smoking-1")).toBeDefined();
  expect(mixedIndex.get("Observation/obs-deep")).toBeNull();
});
