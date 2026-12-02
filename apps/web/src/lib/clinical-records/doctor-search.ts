import "server-only";
import { getPrisma } from "../prisma";
import type { ClinicalDoctorPortalContract, ClinicalDoctorSearchResultContract } from "./client-contracts";
import { milesBetween, type DirectoryPoint } from "./directory-geography";
import { parseDoctorQuery, normalizeDoctorText, type DoctorSearchInput, type DoctorQuery } from "./doctor-query";
import { readDoctorPortalCandidates, type DoctorPortalCandidate } from "./doctor-matching";
import { resolveClinicalProviderDirectoryEntry, resolvePreferredEpicSibling, hashClinicalFhirBaseUrl } from "./provider-directory-store";
import type { ClinicalProviderDirectoryEntry, ClinicalProviderSourceSystem } from "./provider-directory-artifact";
import { athenaStartsEnabled } from "./athena-integration";
import { oracleSearchEnabled } from "./oracle-integration";
import { clinicalLogoPath } from "./provider-logos";
import { cleanProviderName, cleanPlaceText } from "./provider-display";
import { postalCentroid } from "./postal-centroids";
import { countedSourceFilter } from "./source-state";
import { clinicalDoctorOfficeKey } from "./doctor-office-key";
import { readDoctorDirectory, type DoctorDirectoryRow } from "./doctor-directory";

export const ALL_DOCTOR_SOURCE_SYSTEMS: readonly ClinicalProviderSourceSystem[] = ["epic-fhir", "cerner-fhir", "athena-fhir"];
export type DoctorSearchAudience = { memberId: string; sourceSystems: readonly ClinicalProviderSourceSystem[] };
export type DoctorDiscovery = Omit<ClinicalDoctorSearchResultContract, "portals" | "status" | "approximateDistanceMiles" | "officeRequestedAt"> & {
  portalCandidates: DoctorPortalCandidate[];
};

export type RankedDoctor = { discovery: DoctorDiscovery; distance: number | null; score: number };

function enabledEntry(candidate: DoctorPortalCandidate, audience: DoctorSearchAudience) {
  const entry = resolveClinicalProviderDirectoryEntry(candidate.providerDirectoryEntryId, audience.memberId);
  if (!entry || !audience.sourceSystems.includes(entry.sourceSystem)
    || entry.sourceSystem === "athena-fhir" && !athenaStartsEnabled(audience.memberId)
    || entry.sourceSystem === "cerner-fhir" && !oracleSearchEnabled()) return null;
  return resolvePreferredEpicSibling(entry);
}

function portalProjection(entry: ClinicalProviderDirectoryEntry, candidate: DoctorPortalCandidate, doctor: Pick<DoctorDiscovery, "city" | "state">): ClinicalDoctorPortalContract {
  const facility = entry.facilities.find(place => normalizeDoctorText(place.city) === normalizeDoctorText(doctor.city)
    && normalizeDoctorText(place.state) === normalizeDoctorText(doctor.state)) ?? entry.facilities[0];
  const name = cleanProviderName(entry.brandName).slice(0, 160);
  return { id: entry.id, name, place: facility ? [cleanPlaceText(facility.city), facility.state].filter(Boolean).join(", ").slice(0, 240) || null : null,
    logoPath: clinicalLogoPath(entry.id, entry.brandName) ?? null, sourceSystem: entry.sourceSystem,
    possiblyIncludedThrough: null, matchBasis: candidate.matchBasis, confidence: candidate.confidence };
}

/** Only IDs survive discovery. Resolve current flags and member-specific connection hints on every read, including cache hits. */
export async function resolveDoctorDiscoveries(doctors: readonly DoctorDiscovery[], audience: DoctorSearchAudience): Promise<ClinicalDoctorSearchResultContract[]> {
  const hashes = new Map<string, string>();
  const results: ClinicalDoctorSearchResultContract[] = doctors.slice(0, 20).map(({ portalCandidates, ...doctor }) => {
    const portals = portalCandidates.flatMap(candidate => {
      const entry = enabledEntry(candidate, audience);
      if (!entry) return [];
      hashes.set(entry.id, hashClinicalFhirBaseUrl(entry.fhirBaseUrl));
      return [portalProjection(entry, candidate, doctor)];
    }).filter((portal, index, all) => all.findIndex(other => other.id === portal.id) === index);
    return { ...doctor, portals, status: portals.length ? "matched" as const : "unsupported_office" as const, approximateDistanceMiles: null, officeRequestedAt: null };
  });
  const [connections] = await Promise.all([
    hashes.size ? getPrisma().clinicalRecordConnection.findMany({
      where: { ...countedSourceFilter(audience.memberId), fhirBaseHash: { in: [...new Set(hashes.values())] } },
      select: { fhirBaseHash: true, displayName: true }, orderBy: [{ updatedAt: "desc" }, { id: "asc" }], take: 100,
    }) : Promise.resolve([]),
    hydrateOfficeRequests(results, audience.memberId),
  ]);
  for (const doctor of results) for (const portal of doctor.portals) {
    portal.possiblyIncludedThrough = connections.find(connection => connection.fhirBaseHash === hashes.get(portal.id))?.displayName.slice(0, 160) ?? null;
  }
  return results;
}

async function hydrateOfficeRequests(doctors: ClinicalDoctorSearchResultContract[], memberId: string): Promise<void> {
  const offices = doctors.filter(doctor => doctor.status === "unsupported_office")
    .map(doctor => ({ doctor, key: clinicalDoctorOfficeKey({ ...doctor, doctorDisplayName: doctor.displayName }) }));
  if (!offices.length) return;
  const requests = await getPrisma().clinicalDoctorOfficeRequest.findMany({
    where: { memberId, officeKey: { in: [...new Set(offices.map(office => office.key))] } },
    select: { officeKey: true, createdAt: true }, take: 20,
  });
  const dates = new Map(requests.map(request => [request.officeKey, request.createdAt.toISOString()]));
  for (const { doctor, key } of offices) doctor.officeRequestedAt = dates.get(key) ?? null;
}

export function doctorNameScore(row: Pick<DoctorDirectoryRow, "normalizedName" | "normalizedLastName">, query: DoctorQuery) {
  if (row.normalizedName === query.name) return 4;
  if (row.normalizedLastName === query.name) return 3;
  const words = row.normalizedName.split(" ");
  const wanted = query.name.split(" ");
  const lastWords = row.normalizedLastName.split(" ");
  if ((row.normalizedLastName === query.lastName || lastWords.at(-1) === query.lastName) && wanted.every(word => words.includes(word))) return 3;
  // Short forms, initials and a surname still being typed: "jon marlow" for Jonathan, "q a marlow"
  // for Quinn Avery, "jon marl" while typing. Anchored on the surname, below whole words.
  if (wanted.length > 1 && (row.normalizedLastName.startsWith(query.lastName) || lastWords.at(-1)?.startsWith(query.lastName))
    && wanted.every(word => words.some(nameWord => nameWord.startsWith(word)))) return 2;
  if (row.normalizedName.startsWith(query.name)) return 2;
  return row.normalizedLastName.startsWith(query.name) ? 1 : 0;
}

/** The best portal this member can use for a discovery, before any member state is read. */
export function supportedPortalConfidence(doctor: Pick<DoctorDiscovery, "portalCandidates">, audience: DoctorSearchAudience): "high" | "medium" | null {
  const usable = doctor.portalCandidates.filter(candidate => enabledEntry(candidate, audience));
  return usable.some(candidate => candidate.confidence === "high") ? "high" : usable.length ? "medium" : null;
}

function discovery(row: DoctorDirectoryRow): DoctorDiscovery {
  return { id: row.id, source: "cms", npi: row.npi, displayName: row.displayName, credentials: row.credentials, primarySpecialty: row.primarySpecialty,
    practiceName: row.practiceName, street: row.street, city: row.city, state: row.state, postalCode: row.postalCode,
    portalCandidates: readDoctorPortalCandidates(row.portalCandidates) };
}

export async function searchClinicalDoctors(input: DoctorSearchInput, audience: DoctorSearchAudience): Promise<ClinicalDoctorSearchResultContract[]> {
  return hydrateRankedDoctors(await rankClinicalDoctors(parseDoctorQuery(input), input.near, audience), audience);
}

/** Member state (requested offices, existing connections) is read once, for the final list. */
export async function hydrateRankedDoctors(ranked: readonly Pick<RankedDoctor, "discovery" | "distance">[], audience: DoctorSearchAudience): Promise<ClinicalDoctorSearchResultContract[]> {
  const resolved = await resolveDoctorDiscoveries(ranked.map(item => item.discovery), audience);
  return resolved.map((doctor, index) => ({ ...doctor, approximateDistanceMiles: ranked[index]!.distance }));
}

/** Up to 20 local doctors for a parsed query, best first, without member state. */
export async function rankClinicalDoctors(query: DoctorQuery, near: DoctorSearchInput["near"], audience: DoctorSearchAudience): Promise<RankedDoctor[]> {
  if (query.name.length < 2) return [];
  const origin: DirectoryPoint | null = postalCentroid(query.postalCode) ?? (near ? [near.lat, near.lon] : null);
  const rows = [...new Map((await readDoctorDirectory({
    name: query.name, lastName: query.lastName, state: query.state, city: query.city,
    box: origin ? { minLat: origin[0] - 2, maxLat: origin[0] + 2, minLon: origin[1] - 4, maxLon: origin[1] + 4 } : null,
  })).map(row => [row.id, row])).values()];
  const ranked = rows.map(row => {
    const point = row.latitude !== null && row.longitude !== null ? [row.latitude, row.longitude] as const : postalCentroid(row.postalCode);
    const distance = origin && point ? milesBetween(origin, point) : Infinity;
    const supported = readDoctorPortalCandidates(row.portalCandidates).some(candidate => enabledEntry(candidate, audience));
    const placeScore = Number(Boolean(query.state) && row.state === query.state) + Number(Boolean(query.city) && row.normalizedCity === query.city);
    return { row, distance, supported, placeScore, score: doctorNameScore(row, query) };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score || b.placeScore - a.placeScore || (a.distance - b.distance || 0)
    || Number(b.supported) - Number(a.supported) || a.row.id.localeCompare(b.row.id)).slice(0, 20);
  return ranked.map(item => ({ discovery: discovery(item.row), score: item.score,
    distance: Number.isFinite(item.distance) ? Math.round(item.distance) : null }));
}
