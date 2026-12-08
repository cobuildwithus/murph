import { beforeEach, describe, expect, it, vi } from "vitest";
import { directoryRanks, directoryReader, syntheticDoctor, syntheticEpic, syntheticAthena } from "./clinical-doctor-fixtures";
import type { DoctorRankRow, DoctorRowReader } from "../src/lib/clinical-records/doctor-directory";
import type { ClinicalProviderDirectoryEntry } from "../src/lib/clinical-records/provider-directory-artifact";
import { searchClinicalDoctors, resolveDoctorDiscoveries, doctorNameScore, ALL_DOCTOR_SOURCE_SYSTEMS } from "../src/lib/clinical-records/doctor-search";
import { parseDoctorQuery } from "../src/lib/clinical-records/doctor-query";

const mocks = vi.hoisted(() => ({ requests: vi.fn(), sibling: vi.fn(), hash: vi.fn(), directory: vi.fn(), connections: vi.fn(), athena: vi.fn(), oracle: vi.fn(), resolve: vi.fn() }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({ clinicalDoctorOfficeRequest: { findMany: mocks.requests }, clinicalRecordConnection: { findMany: mocks.connections } }) }));
// The mock gives the rows the directory holds; the stand-in hands their index columns to the chooser.
vi.mock("../src/lib/clinical-records/doctor-directory", () => ({ readDoctorDirectory: async (filter: unknown, choose: never) =>
  (await import("./clinical-doctor-fixtures")).chooseDirectoryRows(await mocks.directory(filter, choose), choose) }));
vi.mock("../src/lib/clinical-records/provider-directory-store", () => ({ resolveClinicalProviderDirectoryEntry: mocks.resolve, resolvePreferredEpicSibling: mocks.sibling, hashClinicalFhirBaseUrl: mocks.hash }));
vi.mock("../src/lib/clinical-records/athena-integration", () => ({ athenaStartsEnabled: mocks.athena }));
vi.mock("../src/lib/clinical-records/oracle-integration", () => ({ oracleSearchEnabled: mocks.oracle }));

const audience = { memberId: "synthetic-member", sourceSystems: ALL_DOCTOR_SOURCE_SYSTEMS };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.requests.mockResolvedValue([]); mocks.sibling.mockImplementation(entry => entry); mocks.hash.mockImplementation(base => `hash:${base}`);
  mocks.directory.mockResolvedValue([]); mocks.connections.mockResolvedValue([]);
  mocks.resolve.mockImplementation(id => [syntheticEpic, syntheticAthena].find(entry => entry.id === id) ?? null);
  mocks.athena.mockReturnValue(true); mocks.oracle.mockReturnValue(true);
});

describe("doctor name scoring", () => {
  const row = { normalizedName: "quinn avery marlow", normalizedLastName: "marlow" };
  const score = (query: string, target: typeof row = row) => doctorNameScore(target, parseDoctorQuery({ query }));
  it("ranks whole words above short forms, initials and a surname still being typed", () => {
    expect(score("quinn avery marlow")).toBe(4);
    expect(score("avery marlow")).toBe(3);
    expect(score("marlow")).toBe(3);
    for (const query of ["quin marlow", "q a marlow", "avery marl", "q marlow", "quinn"]) expect(score(query)).toBe(2);
    expect(score("jon marlow")).toBe(0);
    expect(score("avery marlowe")).toBe(0);
    expect(score("marl")).toBe(1);
    // A short surname counts only when it starts the doctor's surname.
    expect(score("quinn ma")).toBe(2);
    expect(score("quinn lo")).toBe(0);
  });
});

describe("bounded local doctor search", () => {
  it("accepts an unpopulated table and skips non-name/short input", async () => {
    expect(await searchClinicalDoctors({ query: "Marin Vale" }, audience)).toEqual([]);
    expect(mocks.directory).toHaveBeenCalledExactlyOnceWith({ name: "marin vale", lastName: "vale", state: "", city: "", box: null }, expect.any(Function));
    mocks.directory.mockClear();
    expect(await searchClinicalDoctors({ query: "" }, audience)).toEqual([]);
    expect(mocks.directory).not.toHaveBeenCalled();
  });
  type Choose = (ranks: DoctorRankRow[], readRows: DoctorRowReader) => Promise<{ row: { id: string } }[]>;
  const chooser = () => mocks.directory.mock.calls.at(-1)![1] as Choose;

  it("reads 30 full rows for 60 equal names, ranked from index columns, and still puts supported portals first", async () => {
    const unsupported = Array.from({ length: 60 }, (_, i) => syntheticDoctor({ id: `cms-${String(i).padStart(2, "0")}`, portalCandidates: [] }));
    const athena = syntheticDoctor({ id: "cms-y-athena", portalCandidates: [{ providerDirectoryEntryId: syntheticAthena.id, matchBasis: "cms_address", confidence: "high" }] });
    const rows = [...unsupported, athena, syntheticDoctor({ id: "cms-z-epic" })];
    mocks.directory.mockResolvedValue(rows);
    const doctors = await searchClinicalDoctors({ query: "Marin Vale" }, audience);
    expect(doctors.map(doctor => doctor.id).slice(0, 3)).toEqual(["cms-y-athena", "cms-z-epic", "cms-00"]);
    expect(doctors).toHaveLength(20);
    const read = vi.fn(directoryReader(rows));
    await chooser()(directoryRanks(rows), read);
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]![0]).toHaveLength(30);
    expect(read.mock.calls[0]![0].slice(0, 2)).toEqual(["cms-y-athena", "cms-z-epic"]);

    // A portal in a system this member cannot use is no reason to read that row first.
    mocks.athena.mockReturnValue(false);
    expect((await searchClinicalDoctors({ query: "Marin Vale" }, audience)).map(doctor => doctor.id).slice(0, 2)).toEqual(["cms-z-epic", "cms-00"]);
  });

  it("keeps reading until the top 20 are proven when estimates flatter many rows", async () => {
    // 30 rows whose index says Epic but whose portal no longer resolves, sorted ahead of 20 truly supported rows.
    const stale = Array.from({ length: 30 }, (_, i) => syntheticDoctor({ id: `cms-${String(i).padStart(2, "0")}`,
      portalCandidates: [{ providerDirectoryEntryId: "epic-removed", matchBasis: "cms_address", confidence: "high" }] }));
    const supported = Array.from({ length: 20 }, (_, i) => syntheticDoctor({ id: `cms-s${String(i).padStart(2, "0")}` }));
    const rows = [...stale, ...supported];
    mocks.directory.mockResolvedValue(rows);
    await searchClinicalDoctors({ query: "Marin Vale" }, audience);
    const ranks = directoryRanks(rows).map(rank => ({ ...rank, portalSystems: 1 }));
    const read = vi.fn(directoryReader(rows));
    const best = await chooser()(ranks, read);
    expect(best.map(item => item.row.id)).toEqual(supported.map(row => row.id));
    expect(read.mock.calls.map(([ids]) => ids.length)).toEqual([30, 20]);
  });

  it("ranks exact names before prefixes, then nearby offices, and keeps unsupported offices", async () => {
    mocks.directory.mockResolvedValue([
      syntheticDoctor({ id: "far", latitude: 45, longitude: -123 }),
      syntheticDoctor({ id: "prefix", normalizedName: "marin valentine", normalizedLastName: "valentine", latitude: 42.36, longitude: -71.06 }),
      syntheticDoctor({ id: "near", portalCandidates: [] }),
    ]);
    const doctors = await searchClinicalDoctors({ query: "Marin Vale", near: { lat: 42.4, lon: -71.1 } }, audience);
    expect(doctors.map(doctor => doctor.id)).toEqual(["near", "far", "prefix"]);
    expect(doctors[0]).toMatchObject({ status: "unsupported_office", source: "cms", officeRequestedAt: null, portals: [] });
    expect(doctors[1]!.portals[0]).toMatchObject({ id: syntheticEpic.id, sourceSystem: "epic-fhir", matchBasis: "cms_address" });
    const box = mocks.directory.mock.calls[0]![0].box;
    for (const [key, value] of Object.entries({ minLat: 40.4, maxLat: 44.4, minLon: -75.1, maxLon: -67.1 })) expect(box[key]).toBeCloseTo(value);
    expect(mocks.connections.mock.calls[0]![0]).toMatchObject({ take: 100 });
  });
  it("uses ZIP ahead of near and scopes city/state before the DB cap", async () => {
    mocks.directory.mockResolvedValue([syntheticDoctor(), syntheticDoctor({ id: "west", latitude: 45, longitude: -123 })]);
    const doctors = await searchClinicalDoctors({ query: "Marin Vale 02108", near: { lat: 45, lon: -123 }, city: "Sampleton", state: "MA" }, audience);
    expect(doctors[0]!.id).toBe("cms-synthetic");
    expect(doctors[0]!.approximateDistanceMiles).toBeLessThan(3);
    const filter = mocks.directory.mock.calls[0]![0];
    expect(filter).toMatchObject({ city: "sampleton", state: "MA" });
    expect(filter.box.minLat).toBeCloseTo(40.36, 1);
  });
  it("ranks exact names ahead of a full window of prefix rows and matches compound surnames", async () => {
    mocks.directory.mockResolvedValue([
      ...Array.from({ length: 100 }, (_, i) => syntheticDoctor({ id: `brian-${i}`, normalizedName: "brian vale", normalizedLastName: "vale" })),
      syntheticDoctor({ id: "exact-ian", normalizedName: "ian vale", normalizedLastName: "vale", displayName: "Dr. Ian Vale, MD" }),
    ]);
    const ian = await searchClinicalDoctors({ query: "Ian Vale" }, audience);
    expect(ian[0]?.id).toBe("exact-ian");

    mocks.directory.mockResolvedValue([
      syntheticDoctor({ id: "compound", normalizedName: "elena de la cruz", normalizedLastName: "de la cruz", displayName: "Dr. Elena De La Cruz, MD" }),
    ]);
    const compound = await searchClinicalDoctors({ query: "De La Cruz" }, audience);
    expect(compound.map(d => d.id)).toEqual(["compound"]);
  });
  it("applies source negotiation, feature flags and current server ID resolution", async () => {
    const oracle: ClinicalProviderDirectoryEntry = { ...syntheticEpic, id: "oracle-synthetic", sourceSystem: "cerner-fhir", integration: "oracle-millennium-r4" };
    mocks.resolve.mockImplementation(id => [syntheticEpic, syntheticAthena, oracle].find(entry => entry.id === id) ?? null);
    mocks.directory.mockResolvedValue([syntheticDoctor({ portalCandidates: [syntheticEpic, syntheticAthena, oracle].map(entry => ({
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
    mocks.directory.mockResolvedValue([syntheticDoctor()]);
    mocks.connections.mockImplementation(({ where }) => [{ fhirBaseHash: where.fhirBaseHash.in[0], displayName: "Existing Synthetic Portal" }]);
    const doctors = await searchClinicalDoctors({ query: "Marin Vale" }, audience);
    expect(doctors[0]!.portals[0]!.possiblyIncludedThrough).toBe("Existing Synthetic Portal");
    expect(JSON.stringify(doctors)).not.toContain("https:");
    expect(await resolveDoctorDiscoveries([], audience)).toEqual([]);
  });
  it("uses cached sibling selection and FHIR hashing for the preferred portal", async () => {
    mocks.directory.mockResolvedValue([syntheticDoctor()]);
    mocks.sibling.mockImplementation(entry => ({ ...entry, id: "epic-preferred", brandName: "Preferred Synthetic Portal" }));
    const doctors = await searchClinicalDoctors({ query: "Marin Vale" }, audience);
    expect(doctors[0]!.portals[0]).toMatchObject({ id: "epic-preferred", name: "Preferred Synthetic Portal" });
    expect(mocks.sibling).toHaveBeenCalledWith(syntheticEpic);
    expect(mocks.hash).toHaveBeenCalledWith(syntheticEpic.fhirBaseUrl);
  });
});
