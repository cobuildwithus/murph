import "server-only";
import type { ClinicalDoctorDirectory, Prisma } from "@prisma/client";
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

export const ALL_DOCTOR_SOURCE_SYSTEMS: readonly ClinicalProviderSourceSystem[] = ["epic-fhir", "cerner-fhir", "athena-fhir"];
export type DoctorSearchAudience = { memberId: string; sourceSystems: readonly ClinicalProviderSourceSystem[] };
export type DoctorDiscovery = Omit<ClinicalDoctorSearchResultContract, "portals" | "status" | "approximateDistanceMiles" | "officeRequestedAt"> & {
  portalCandidates: DoctorPortalCandidate[];
};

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

export function doctorNameScore(row: Pick<ClinicalDoctorDirectory, "normalizedName" | "normalizedLastName">, query: DoctorQuery) {
  if (row.normalizedName === query.name) return 4;
  if (row.normalizedLastName === query.name) return 3;
  const words = row.normalizedName.split(" ");
  const wanted = query.name.split(" ");
  const lastWords = row.normalizedLastName.split(" ");
  if ((row.normalizedLastName === query.lastName || lastWords.at(-1) === query.lastName) && wanted.every(word => words.includes(word))) return 3;
  if (row.normalizedName.startsWith(query.name)) return 2;
  return row.normalizedLastName.startsWith(query.name) ? 1 : 0;
}

function discovery(row: ClinicalDoctorDirectory): DoctorDiscovery {
  return { id: row.id, source: "cms", npi: row.npi, displayName: row.displayName, credentials: row.credentials, primarySpecialty: row.primarySpecialty,
    practiceName: row.practiceName, street: row.street, city: row.city, state: row.state, postalCode: row.postalCode,
    portalCandidates: readDoctorPortalCandidates(row.portalCandidates) };
}

export async function searchClinicalDoctors(input: DoctorSearchInput, audience: DoctorSearchAudience): Promise<ClinicalDoctorSearchResultContract[]> {
  const query = parseDoctorQuery(input);
  if (query.name.length < 2) return [];
  const origin: DirectoryPoint | null = postalCentroid(query.postalCode) ?? (input.near ? [input.near.lat, input.near.lon] : null);
  const exactWhere: Prisma.ClinicalDoctorDirectoryWhereInput = { OR: [
    { normalizedName: query.name },
    { normalizedLastName: query.name },
  ] };
  const names: Prisma.ClinicalDoctorDirectoryWhereInput = { OR: [
    { normalizedName: { startsWith: query.name } },
    { normalizedLastName: { startsWith: query.name } },
    { normalizedLastName: query.lastName, AND: query.name.split(" ").map(word => ({ normalizedName: { contains: word } })) },
  ] };
  const nearby: Prisma.ClinicalDoctorDirectoryWhereInput | null = origin ? {
    latitude: { gte: origin[0] - 2, lte: origin[0] + 2 }, longitude: { gte: origin[1] - 4, lte: origin[1] + 4 },
  } : null;
  const locality = { ...(query.state ? { state: query.state } : {}), ...(query.city ? { normalizedCity: query.city } : {}) };
  const table = getPrisma().clinicalDoctorDirectory;
  const read = (where: Prisma.ClinicalDoctorDirectoryWhereInput, take = 100) => table.findMany({ where, take, orderBy: [{ normalizedName: "asc" }, { id: "asc" }] });
  // Prioritize exact name/surname matches independently of alphabetical prefix caps.
  const [exact, preferred, general] = await Promise.all([
    read(exactWhere, 40),
    (nearby || query.state || query.city) ? read({ AND: [names, locality, ...(nearby ? [nearby] : [])] }) : Promise.resolve([]),
    read(names),
  ]);
  const rows = [...new Map([...exact, ...preferred, ...general].map(row => [row.id, row])).values()];
  const ranked = rows.map(row => {
    const point = row.latitude !== null && row.longitude !== null ? [row.latitude, row.longitude] as const : postalCentroid(row.postalCode);
    const distance = origin && point ? milesBetween(origin, point) : Infinity;
    const supported = readDoctorPortalCandidates(row.portalCandidates).some(candidate => enabledEntry(candidate, audience));
    const placeScore = Number(Boolean(query.state) && row.state === query.state) + Number(Boolean(query.city) && row.normalizedCity === query.city);
    return { row, distance, supported, placeScore, score: doctorNameScore(row, query) };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score || b.placeScore - a.placeScore || (a.distance - b.distance || 0)
    || Number(b.supported) - Number(a.supported) || a.row.id.localeCompare(b.row.id)).slice(0, 20);
  const resolved = await resolveDoctorDiscoveries(ranked.map(item => discovery(item.row)), audience);
  return resolved.map((doctor, index) => ({ ...doctor, approximateDistanceMiles: Number.isFinite(ranked[index]!.distance) ? Math.round(ranked[index]!.distance) : null }));
}
