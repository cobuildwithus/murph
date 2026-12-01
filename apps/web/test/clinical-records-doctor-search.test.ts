import { beforeEach, describe, expect, it, vi } from "vitest";
import { syntheticDoctor, syntheticEpic, syntheticAthena } from "./clinical-doctor-fixtures";
import type { ClinicalProviderDirectoryEntry } from "../src/lib/clinical-records/provider-directory-artifact";
import { searchClinicalDoctors, resolveDoctorDiscoveries, ALL_DOCTOR_SOURCE_SYSTEMS } from "../src/lib/clinical-records/doctor-search";

const mocks = vi.hoisted(() => ({ requests: vi.fn(), sibling: vi.fn(), hash: vi.fn(), findMany: vi.fn(), connections: vi.fn(), athena: vi.fn(), oracle: vi.fn(), resolve: vi.fn() }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({ clinicalDoctorDirectory: { findMany: mocks.findMany }, clinicalDoctorOfficeRequest: { findMany: mocks.requests }, clinicalRecordConnection: { findMany: mocks.connections } }) }));
vi.mock("../src/lib/clinical-records/provider-directory-store", () => ({ resolveClinicalProviderDirectoryEntry: mocks.resolve, resolvePreferredEpicSibling: mocks.sibling, hashClinicalFhirBaseUrl: mocks.hash }));
vi.mock("../src/lib/clinical-records/athena-integration", () => ({ athenaStartsEnabled: mocks.athena }));
vi.mock("../src/lib/clinical-records/oracle-integration", () => ({ oracleSearchEnabled: mocks.oracle }));

const audience = { memberId: "synthetic-member", sourceSystems: ALL_DOCTOR_SOURCE_SYSTEMS };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.requests.mockResolvedValue([]); mocks.sibling.mockImplementation(entry => entry); mocks.hash.mockImplementation(base => `hash:${base}`);
  mocks.findMany.mockResolvedValue([]); mocks.connections.mockResolvedValue([]);
  mocks.resolve.mockImplementation(id => [syntheticEpic, syntheticAthena].find(entry => entry.id === id) ?? null);
  mocks.athena.mockReturnValue(true); mocks.oracle.mockReturnValue(true);
});

describe("bounded local doctor search", () => {
  it("accepts an unpopulated table and skips non-name/short input", async () => {
    expect(await searchClinicalDoctors({ query: "Marin Vale" }, audience)).toEqual([]);
    expect(mocks.findMany.mock.calls.every(([args]) => args.take <= 100)).toBe(true);
    mocks.findMany.mockClear();
    expect(await searchClinicalDoctors({ query: "" }, audience)).toEqual([]);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
  it("ranks exact names before prefixes, then nearby offices, and keeps unsupported offices", async () => {
    mocks.findMany.mockResolvedValue([
      syntheticDoctor({ id: "far", latitude: 45, longitude: -123 }),
      syntheticDoctor({ id: "prefix", normalizedName: "marin valentine", normalizedLastName: "valentine", latitude: 42.36, longitude: -71.06 }),
      syntheticDoctor({ id: "near", portalCandidates: [] }),
    ]);
    const doctors = await searchClinicalDoctors({ query: "Marin Vale", near: { lat: 42.4, lon: -71.1 } }, audience);
    expect(doctors.map(doctor => doctor.id)).toEqual(["near", "far", "prefix"]);
    expect(doctors[0]).toMatchObject({ status: "unsupported_office", source: "cms", officeRequestedAt: null, portals: [] });
    expect(doctors[1]!.portals[0]).toMatchObject({ id: syntheticEpic.id, sourceSystem: "epic-fhir", matchBasis: "cms_address" });
    expect(mocks.findMany.mock.calls.every(([args]) => args.take <= 100)).toBe(true);
    expect(mocks.connections.mock.calls[0]![0]).toMatchObject({ take: 100 });
  });
  it("uses ZIP ahead of near and scopes city/state before the DB cap", async () => {
    mocks.findMany.mockResolvedValue([syntheticDoctor(), syntheticDoctor({ id: "west", latitude: 45, longitude: -123 })]);
    const doctors = await searchClinicalDoctors({ query: "Marin Vale 02108", near: { lat: 45, lon: -123 }, city: "Sampleton", state: "MA" }, audience);
    expect(doctors[0]!.id).toBe("cms-synthetic");
    expect(doctors[0]!.approximateDistanceMiles).toBeLessThan(3);
    const serialized = JSON.stringify(mocks.findMany.mock.calls);
    expect(serialized).toContain('"normalizedCity":"sampleton"');
    expect(serialized).toContain('"state":"MA"');
  });
  it("prioritizes exact matches ahead of substring prefix caps and matches compound surnames", async () => {
    mocks.findMany.mockImplementation(({ where }) => {
      const text = JSON.stringify(where);
      if (text.includes('"normalizedName":"ian vale"')) {
        return [syntheticDoctor({ id: "exact-ian", normalizedName: "ian vale", normalizedLastName: "vale", displayName: "Dr. Ian Vale, MD" })];
      }
      return Array.from({ length: 100 }, (_, i) =>
        syntheticDoctor({ id: `brian-${i}`, normalizedName: "brian vale", normalizedLastName: "vale" }),
      );
    });
    const ian = await searchClinicalDoctors({ query: "Ian Vale" }, audience);
    expect(ian[0]?.id).toBe("exact-ian");

    mocks.findMany.mockResolvedValue([
      syntheticDoctor({ id: "compound", normalizedName: "elena de la cruz", normalizedLastName: "de la cruz", displayName: "Dr. Elena De La Cruz, MD" }),
    ]);
    const compound = await searchClinicalDoctors({ query: "De La Cruz" }, audience);
    expect(compound.map(d => d.id)).toEqual(["compound"]);
  });
  it("applies source negotiation, feature flags and current server ID resolution", async () => {
    const oracle: ClinicalProviderDirectoryEntry = { ...syntheticEpic, id: "oracle-synthetic", sourceSystem: "cerner-fhir", integration: "oracle-millennium-r4" };
    mocks.resolve.mockImplementation(id => [syntheticEpic, syntheticAthena, oracle].find(entry => entry.id === id) ?? null);
    mocks.findMany.mockResolvedValue([syntheticDoctor({ portalCandidates: [syntheticEpic, syntheticAthena, oracle].map(entry => ({
      providerDirectoryEntryId: entry.id, matchBasis: "cms_org_name", confidence: "high",
    })) })]);
    expect((await searchClinicalDoctors({ query: "Marin Vale" }, audience))[0]!.portals).toHaveLength(3);
    mocks.athena.mockReturnValue(false); mocks.oracle.mockReturnValue(false);
    expect((await searchClinicalDoctors({ query: "Marin Vale" }, audience))[0]!.portals.map(portal => portal.id)).toEqual([syntheticEpic.id]);
    mocks.athena.mockReturnValue(true); mocks.oracle.mockReturnValue(true);
    expect((await searchClinicalDoctors({ query: "Marin Vale" }, { ...audience, sourceSystems: ["epic-fhir"] }))[0]!.portals).toHaveLength(1);
    mocks.resolve.mockReturnValue(null);
    expect((await searchClinicalDoctors({ query: "Marin Vale" }, audience))[0]!.status).toBe("unsupported_office");
  });
  it("adds same-base existing-source hints without exposing a FHIR URL", async () => {
    mocks.findMany.mockResolvedValue([syntheticDoctor()]);
    mocks.connections.mockImplementation(({ where }) => [{ fhirBaseHash: where.fhirBaseHash.in[0], displayName: "Existing Synthetic Portal" }]);
    const doctors = await searchClinicalDoctors({ query: "Marin Vale" }, audience);
    expect(doctors[0]!.portals[0]!.possiblyIncludedThrough).toBe("Existing Synthetic Portal");
    expect(JSON.stringify(doctors)).not.toContain("https:");
    expect(await resolveDoctorDiscoveries([], audience)).toEqual([]);
  });
  it("uses cached sibling selection and FHIR hashing for the preferred portal", async () => {
    mocks.findMany.mockResolvedValue([syntheticDoctor()]);
    mocks.sibling.mockImplementation(entry => ({ ...entry, id: "epic-preferred", brandName: "Preferred Synthetic Portal" }));
    const doctors = await searchClinicalDoctors({ query: "Marin Vale" }, audience);
    expect(doctors[0]!.portals[0]).toMatchObject({ id: "epic-preferred", name: "Preferred Synthetic Portal" });
    expect(mocks.sibling).toHaveBeenCalledWith(syntheticEpic);
    expect(mocks.hash).toHaveBeenCalledWith(syntheticEpic.fhirBaseUrl);
  });
});
