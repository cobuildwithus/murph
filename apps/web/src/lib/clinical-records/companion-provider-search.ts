import type { HostedClinicalRecordsDirectoryMatch } from "@murphai/hosted-execution/clinical-records";

import { clinicalProviderPlaceLabels, type ClinicalProviderSearchResultContract } from "./client-contracts";
import type { DirectoryLocality, LocationCell } from "./directory-geography";
import { ALL_DOCTOR_SOURCE_SYSTEMS, searchClinicalDoctors } from "./doctor-search";
import { medicalRecordsConnectUrl } from "./medical-records-link";
import { searchClinicalProviderDirectory } from "./provider-directory-store";
import { clinicalLogoPath } from "./provider-logos";

const ASSISTANT_MATCHES_PER_KIND = 5;

function discoveryPlace(provider: ClinicalProviderSearchResultContract): string {
  const facility = provider.matchedFacility;
  if (!facility) return "";
  const miles = facility.approximateDistanceMiles;
  if (miles === undefined) return [facility.city, facility.state].filter(Boolean).join(", ");
  return [facility.city ?? facility.state, miles < 1 ? "less than 1 mi" : `${miles} mi`].filter(Boolean).join(" · ");
}

function appRow(provider: ClinicalProviderSearchResultContract, discovery: boolean) {
  return {
    id: provider.id,
    name: provider.brandName,
    place: discovery ? discoveryPlace(provider) : clinicalProviderPlaceLabels(provider).join(" · "),
    matchedFacility: provider.matchedFacility,
    sharedPlaces: provider.sharedPlaces,
    possiblyIncludedThrough: provider.possiblyIncludedThrough,
    logoPath: clinicalLogoPath(provider.id, provider.brandName),
  };
}

/**
 * The app's Find search: grouped portal rows and nearby doctors. A provider id
 * that still names a portal returns just that row, so a link from Murph opens
 * on it; any other id leaves the query to search as usual. An empty query
 * lists hospitals near the device cell or the network's city.
 */
export async function searchCompanionProviders(input: {
  locality?: DirectoryLocality | null;
  near?: LocationCell;
  providerId?: string;
  query: string;
}, memberId: string) {
  // The app projection carries no vendor field, so it accepts every server-enabled source.
  const sourceSystems = ALL_DOCTOR_SOURCE_SYSTEMS;
  if (input.providerId) {
    const { providers } = await searchClinicalProviderDirectory({ providerId: input.providerId }, memberId, sourceSystems);
    if (providers.length) return { doctors: [], providers: providers.map(provider => appRow(provider, false)) };
  }
  const discovery = !input.query.trim();
  if (discovery && !input.near && !input.locality) return { doctors: [], providers: [] };
  const [{ providers }, doctors] = await Promise.all([
    searchClinicalProviderDirectory(
      input.locality ? { locality: input.locality, includeDistance: false } : { query: input.query, near: input.near, includeDistance: true },
      memberId,
      sourceSystems,
    ),
    discovery ? Promise.resolve([]) : searchClinicalDoctors({ query: input.query, near: input.near }, { memberId, sourceSystems }),
  ]);
  return { doctors, providers: providers.map(provider => appRow(provider, discovery)) };
}

/** The same search for Murph: a few hospitals and doctors in plain words, and a link for each that can connect now. */
export async function searchClinicalRecordsDirectoryForAssistant(query: string, memberId: string): Promise<HostedClinicalRecordsDirectoryMatch[]> {
  const { doctors, providers } = await searchCompanionProviders({ query }, memberId);
  const placeOf = (city: string | null | undefined, state: string | null | undefined) =>
    [city, state].filter(Boolean).join(", ") || undefined;
  return [
    ...providers.slice(0, ASSISTANT_MATCHES_PER_KIND).map(provider => ({
      kind: "hospital" as const,
      name: provider.name,
      place: placeOf(provider.matchedFacility?.city, provider.matchedFacility?.state),
      connectUrl: medicalRecordsConnectUrl(provider.id),
    })),
    ...doctors.slice(0, ASSISTANT_MATCHES_PER_KIND).map(doctor => {
      // Only a sure match holds their records; a hospital they merely work at may not.
      const portal = doctor.portals.find(candidate => candidate.confidence === "high");
      return {
        kind: "doctor" as const,
        name: doctor.displayName,
        specialty: doctor.primarySpecialty || undefined,
        practice: doctor.practiceName || undefined,
        place: placeOf(doctor.city, doctor.state),
        ...(portal && { recordsFrom: portal.name, connectUrl: medicalRecordsConnectUrl(portal.id) }),
      };
    }),
  ];
}
