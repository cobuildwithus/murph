import type { ClinicalProviderDirectoryEntry } from "../src/lib/clinical-records/provider-directory-artifact";
import type { DoctorDirectoryRow, DoctorRankRow, DoctorRowReader } from "../src/lib/clinical-records/doctor-directory";
import { DOCTOR_PORTAL_SYSTEM_BITS, readDoctorPortalCandidates } from "../src/lib/clinical-records/doctor-matching";
import { ATHENA_ENTRY_DEFAULTS } from "../src/lib/clinical-records/athena-policy";
import { EPIC_ACQUISITION_POLICY_ID, EPIC_BETA_REQUESTED_BASE_SCOPES, EPIC_BETA_RESOURCE_TYPES } from "../src/lib/clinical-records/epic-policy";

export const syntheticEpic: ClinicalProviderDirectoryEntry = {
  id: "epic-synthetic", brandName: "Copper Birch Health", aliases: ["Copper Birch Physicians"], sourceSystem: "epic-fhir",
  clientIdEnvironmentKey: "EPIC_SMART_CLIENT_ID", policyId: EPIC_ACQUISITION_POLICY_ID,
  requestedBaseScopes: EPIC_BETA_REQUESTED_BASE_SCOPES, resourceTypes: EPIC_BETA_RESOURCE_TYPES,
  fhirBaseUrl: "https://portal.copper-birch.example.test/fhir/r4",
  facilities: [{ name: "Copper Birch Clinic", street: ["47 Cedar Road"], city: "Sampleton", state: "MA", postalCode: "02108", coordinate: [42.36, -71.06] }],
};
export const syntheticAthena: ClinicalProviderDirectoryEntry = {
  ...ATHENA_ENTRY_DEFAULTS, id: "athena-0123456789abcdef0123", brandName: "Silver Meadow Medicine", aliases: [],
  fhirBaseUrl: "https://api.platform.athenahealth.com/fhir/r4/synthetic",
  facilities: [{ name: "Silver Meadow Medicine", street: ["83 Pine Avenue"], city: "Sampleton", state: "MA", postalCode: "02108" }],
};
export function syntheticDoctor(overrides: Partial<DoctorDirectoryRow> = {}): DoctorDirectoryRow {
  return { id: "cms-synthetic", npi: "0000000001", normalizedName: "marin vale", normalizedLastName: "vale",
    displayName: "Dr. Marin Vale, MD", credentials: "MD", primarySpecialty: "Internal Medicine", practiceName: "Copper Birch Health",
    street: ["47 Cedar Rd"], city: "Sampleton", normalizedCity: "sampleton", state: "MA", postalCode: "02108",
    latitude: 42.36, longitude: -71.06,
    portalCandidates: [{ providerDirectoryEntryId: syntheticEpic.id, matchBasis: "cms_address", confidence: "high" }],
    ...overrides };
}

/**
 * readDoctorDirectory over fixed rows: their index columns go to the chooser (portal systems taken
 * from the synthetic entries), and it reads full rows by id.
 */
export function chooseDirectoryRows<Result>(rows: readonly DoctorDirectoryRow[],
  choose: (ranks: DoctorRankRow[], readRows: DoctorRowReader) => Promise<Result[]>): Promise<Result[]> {
  return choose(directoryRanks(rows), directoryReader(rows));
}

/** Full rows by id from fixed rows, as the directory's row read returns them. */
export function directoryReader(rows: readonly DoctorDirectoryRow[]): DoctorRowReader {
  return async ids => rows.filter(row => ids.includes(row.id));
}

/** The index columns of directory rows, as the ranking read returns them. */
export function directoryRanks(rows: readonly DoctorDirectoryRow[]): DoctorRankRow[] {
    const entries = [syntheticEpic, syntheticAthena];
    return rows.map(row => ({
      id: row.id, normalizedName: row.normalizedName, normalizedLastName: row.normalizedLastName, normalizedCity: row.normalizedCity,
      state: row.state, latitude: row.latitude, longitude: row.longitude,
      portalSystems: readDoctorPortalCandidates(row.portalCandidates).reduce((bits, candidate) => {
        const entry = entries.find(item => item.id === candidate.providerDirectoryEntryId);
        return entry ? bits | DOCTOR_PORTAL_SYSTEM_BITS[entry.sourceSystem] : bits;
      }, 0),
    }));
}
