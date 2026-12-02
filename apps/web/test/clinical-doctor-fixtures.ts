import type { ClinicalDoctorDirectory } from "@prisma/client";
import type { ClinicalProviderDirectoryEntry } from "../src/lib/clinical-records/provider-directory-artifact";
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
export function syntheticDoctor(overrides: Partial<ClinicalDoctorDirectory> = {}): ClinicalDoctorDirectory {
  return { id: "cms-synthetic", npi: "0000000001", normalizedName: "marin vale", normalizedLastName: "vale",
    displayName: "Dr. Marin Vale, MD", credentials: "MD", primarySpecialty: "Internal Medicine", practiceName: "Copper Birch Health",
    street: ["47 Cedar Rd"], city: "Sampleton", normalizedCity: "sampleton", state: "MA", postalCode: "02108",
    latitude: 42.36, longitude: -71.06,
    portalCandidates: [{ providerDirectoryEntryId: syntheticEpic.id, matchBasis: "cms_address", confidence: "high" }],
    sourceVersion: "synthetic-v1", createdAt: new Date("2026-01-01T00:00:00Z"), updatedAt: new Date("2026-01-01T00:00:00Z"), ...overrides };
}
