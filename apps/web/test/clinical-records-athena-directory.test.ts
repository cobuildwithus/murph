import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

import { buildAthenaDirectoryArtifact } from "../scripts/import-athena-clinical-provider-directory";
import { searchClinicalProviderDirectorySnapshot, CLINICAL_PROVIDER_DIRECTORY_SCHEMA } from "../src/lib/clinical-records/provider-directory";
import { athenaPracticeId } from "../src/lib/clinical-records/athena-policy";
import {
  athenaDirectoryVersion, findAthenaDirectoryEntry, namedAthenaPractice, readAthenaDirectoryEntries, searchAthenaDirectoryCandidates,
} from "../src/lib/clinical-records/athena-directory";

const { base, second, copy, other, bundle } = vi.hoisted(() => {
  const base = "https://api.platform.athenahealth.com/870122/brand/2/csg/3/fhir/r4";
  const second = "https://api.platform.athenahealth.com/870124/brand/2/csg/7/fhir/r4";
  // copy publishes base's practices again under the same brand, with one more site; other is a different practice listing one of them.
  const copy = "https://api.platform.athenahealth.com/870126/brand/2/csg/3/fhir/r4";
  const other = "https://api.platform.athenahealth.com/870127/brand/2/csg/3/fhir/r4";
  function endpoint(id: string, address: string, status = "active") {
    return { resourceType: "Endpoint", id, address, status, connectionType: { code: "hl7-fhir-rest" } };
  }
  function org(name: string, endpointId: string, cities: string[]) {
    return {
      resourceType: "Organization", name, endpoint: [{ reference: "Endpoint/global" }, { reference: "Endpoint/" + endpointId }],
      address: cities.map(city => ({ city, state: "IL", postalCode: city === "Quartz Harbor" ? "60601" : "62701", line: ["40 Juniper Terrace"] })),
    };
  }
  const resources = [
    endpoint("global", "https://api.platform.athenahealth.com/fhir/r4"),
    endpoint("first", base), endpoint("second", second), endpoint("copy", copy), endpoint("other", other),
    endpoint("retired", "https://api.platform.athenahealth.com/870128/brand/2/csg/3/fhir/r4", "off"),
    org("Alder Kite Pediatrics", "first", ["Quartz Harbor", "Meadow Bay"]),
    org("Frost Lantern Clinic", "first", ["Meadow Bay"]), org("Frost Lantern Clinic", "first", ["Meadow Bay"]),
    org("Poppy Dune Care", "second", ["Quartz Harbor"]), org("Ghost Clinic", "retired", ["Quartz Harbor"]),
    org("Alder Kite Pediatrics", "copy", ["Quartz Harbor", "Meadow Bay"]), org("Frost Lantern Clinic", "copy", ["Meadow Bay", "Quartz Harbor"]),
    org("Wren Basin Hospitalists", "other", ["Meadow Bay"]), org("Frost Lantern Clinic", "other", ["Meadow Bay"]),
  ];
  return { base, second, copy, other, bundle: { resourceType: "Bundle", type: "collection", timestamp: "2025-04-01T12:00:00Z",
    entry: resources.map(resource => ({ resource })) } };
});
vi.mock("../src/lib/clinical-records/athena-directory-snapshot", async (importOriginal) => {
  const snapshot = await importOriginal<typeof import("../src/lib/clinical-records/athena-directory-snapshot")>();
  const { buildAthenaDirectoryArtifact: build } = await import("../scripts/import-athena-clinical-provider-directory");
  return { ...snapshot, readAthenaDirectoryArtifact: () => build(Buffer.from(JSON.stringify(bundle))) };
});

describe("athenahealth practice directory", () => {
  it("imports only scoped active FHIR endpoints and reproduces the same projection independent of source order", () => {
    const original = buildAthenaDirectoryArtifact(Buffer.from(JSON.stringify(bundle)));
    const reordered = buildAthenaDirectoryArtifact(Buffer.from(JSON.stringify({ ...bundle, entry: [...bundle.entry].reverse() })));
    expect(original.entryCount).toBe(4);
    expect(original.rowsGzip).toBe(reordered.rowsGzip);
    expect(original.sourceSha256).not.toBe(reordered.sourceSha256);
    expect(athenaDirectoryVersion()).toContain(original.sourceSha256.slice(0, 16));
    expect(gunzipSync(Buffer.from(original.rowsGzip, "base64")).toString()).not.toContain("Ghost Clinic");
    const selected = findAthenaDirectoryEntry(athenaPracticeId(base));
    expect(selected).toMatchObject({ fhirBaseUrl: base, brandName: "Alder Kite Pediatrics", aliases: ["Frost Lantern Clinic"] });
    expect(selected?.facilities).toHaveLength(3);
    expect(readAthenaDirectoryEntries().map(x => x.fhirBaseUrl)).toEqual([base, second, copy, other]);
    expect(findAthenaDirectoryEntry("athena-phr")).toBeNull();
  });

  it("fails closed on an unknown reference, duplicate endpoint ID or untrusted authority", () => {
    function append(resource: object) {
      return Buffer.from(JSON.stringify({ ...bundle, entry: [...bundle.entry, { resource }] }));
    }
    expect(() => buildAthenaDirectoryArtifact(append({ resourceType: "Organization", name: "Lost Clinic", endpoint: [{ reference: "Endpoint/missing" }] }))).toThrow(/Unresolved/u);
    expect(() => buildAthenaDirectoryArtifact(append(bundle.entry[0]!.resource))).toThrow(/duplicate/u);
    expect(() => buildAthenaDirectoryArtifact(append({ resourceType: "Endpoint", id: "stray", address: "https://example.test/215/brand/1/csg/1/fhir/r4",
      status: "active", connectionType: { code: "hl7-fhir-rest" } }))).toThrow(/Unexpected/u);
  });

  it("titles a search result with the practice that matched while connecting through its portal", () => {
    // The same brand's second portal is a duplicate; another practice listing the same clinic is not.
    const result = searchAthenaDirectoryCandidates({ query: "frost meadow" });
    expect(result.map(x => x.fhirBaseUrl)).toEqual([base, other]);
    expect(result[0]).toMatchObject({ id: athenaPracticeId(base), brandName: "Frost Lantern Clinic",
      facilities: [{ name: "Frost Lantern Clinic", city: "Meadow Bay" }] });
    const snapshot = { schema: CLINICAL_PROVIDER_DIRECTORY_SCHEMA, generatedAt: bundle.timestamp, entries: result,
      sourceBundleSha256: "0".repeat(64), version: "directory-test" };
    const { providers } = searchClinicalProviderDirectorySnapshot(snapshot, { query: "frost meadow", grouped: true, sourceSystems: ["athena-fhir"] });
    expect(providers.map(provider => provider.id)).toEqual([athenaPracticeId(base), athenaPracticeId(other)]);
    const [ranked] = providers;
    expect(ranked?.brandName).toBe("Frost Lantern Clinic");
    expect(findAthenaDirectoryEntry(ranked!.id)).toMatchObject({ brandName: "Alder Kite Pediatrics", fhirBaseUrl: base });
    expect(ranked?.matchedFacility).toMatchObject({ name: "Frost Lantern Clinic", city: "Meadow Bay" });
    expect(searchAthenaDirectoryCandidates({ query: "unlisted" })).toEqual([]);
    expect(searchAthenaDirectoryCandidates({ query: "quartz" })).toHaveLength(2);
  });

  it("names a portal's source for the practice picked, never for a name the portal doesn't publish", () => {
    const portal = findAthenaDirectoryEntry(athenaPracticeId(base))!;
    const picked = namedAthenaPractice(portal, "Frost Lantern Clinic");
    expect(picked).toMatchObject({ id: portal.id, fhirBaseUrl: base, brandName: "Frost Lantern Clinic", aliases: ["Alder Kite Pediatrics"] });
    expect(picked.facilities).toEqual(portal.facilities);
    expect(namedAthenaPractice(portal, "Wren Basin Hospitalists")).toBe(portal);
    expect(namedAthenaPractice(portal, "frost lantern clinic")).toBe(portal);
    expect(namedAthenaPractice(portal, null)).toBe(portal);
    expect(namedAthenaPractice({ ...portal, fhirBaseUrl: other }, "Frost Lantern Clinic").brandName).toBe("Alder Kite Pediatrics");
    // A reconnect keeps the source's name, even one the directory no longer publishes, unless another practice is picked.
    expect(namedAthenaPractice(portal, null, "Frost Lantern Family Clinic").brandName).toBe("Frost Lantern Family Clinic");
    expect(namedAthenaPractice(portal, "Frost Lantern Family Clinic", "Frost Lantern Family Clinic").brandName).toBe("Frost Lantern Family Clinic");
    expect(namedAthenaPractice(portal, "Wren Basin Hospitalists", "Frost Lantern Clinic").brandName).toBe("Frost Lantern Clinic");
    expect(namedAthenaPractice(portal, "Alder Kite Pediatrics", "Frost Lantern Clinic")).toBe(portal);
    expect(namedAthenaPractice(portal, null, "Alder Kite Pediatrics")).toBe(portal);
  });

  it("locates ZIP searches through the shared distance contract", () => {
    const postalCentroid = (zip: string | null) => zip === "60601" ? [41.8, -87.6] as const : [39.8, -89.6] as const;
    const near = searchAthenaDirectoryCandidates({ query: "60601", postalCentroid });
    expect(near.map(x => x.fhirBaseUrl).sort()).toEqual([base, second]);
    const away = searchAthenaDirectoryCandidates({ near: { lat: 32, lon: -117 }, postalCentroid });
    expect(away).toEqual([]);
  });

  it("restricts network discovery to practices with a site in the exact city and state", () => {
    const search = (city: string, state: string) => searchAthenaDirectoryCandidates({ locality: { city, state } });
    expect(search("quartz harbor", "IL").map(entry => entry.fhirBaseUrl).sort()).toEqual([base, second]);
    expect(search("Quartz", "IL")).toEqual([]);
    expect(search("Quartz Harbor", "IA")).toEqual([]);
  });
});
