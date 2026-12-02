import "server-only";
import { getPrisma } from "../prisma";
import type { ClinicalDoctorPortalContract, ClinicalDoctorSearchResultContract } from "./client-contracts";
import { milesBetween, type DirectoryPoint } from "./directory-geography";
import { parseDoctorQuery, normalizeDoctorText, type DoctorSearchInput, type DoctorQuery } from "./doctor-query";
import { DOCTOR_PORTAL_SYSTEM_BITS, readDoctorPortalCandidates, type DoctorPortalCandidate } from "./doctor-matching";
import { resolveClinicalProviderDirectoryEntry, resolvePreferredEpicSibling, hashClinicalFhirBaseUrl } from "./provider-directory-store";
import type { ClinicalProviderDirectoryEntry, ClinicalProviderSourceSystem } from "./provider-directory-artifact";
import { athenaStartsEnabled } from "./athena-integration";
import { oracleSearchEnabled } from "./oracle-integration";
import { clinicalLogoPath } from "./provider-logos";
import { cleanProviderName, cleanPlaceText } from "./provider-display";
import { postalCentroid } from "./postal-centroids";
import { countedSourceFilter } from "./source-state";
import { clinicalDoctorOfficeKey } from "./doctor-office-key";
import { readDoctorDirectory, type DoctorDirectoryRow, type DoctorRankRow, type DoctorRowReader } from "./doctor-directory";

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

const SHOWN = 20;
/** Full rows read first: the 20 shown, with room for estimates that flattered. Later batches double. */
const FIRST_READ = 30;

type Rankable<Row extends { id: string } = { id: string }> = { row: Row; score: number; placeScore: number; distance: number; supported: boolean };
const byRank = (a: Rankable, b: Rankable) => b.score - a.score || b.placeScore - a.placeScore || (a.distance - b.distance || 0)
  || Number(b.supported) - Number(a.supported) || a.row.id.localeCompare(b.row.id);

/** The portal systems this member can connect through, as DOCTOR_PORTAL_SYSTEM_BITS; enabledEntry decides per portal. */
function enabledPortalSystems(audience: DoctorSearchAudience): number {
  return audience.sourceSystems.reduce((bits, system) => system === "athena-fhir" && !athenaStartsEnabled(audience.memberId)
    || system === "cerner-fhir" && !oracleSearchEnabled() ? bits : bits | DOCTOR_PORTAL_SYSTEM_BITS[system], 0);
}

/**
 * Each candidate's best possible rank, from index columns alone. Name and place are exact. A row
 * without coordinates counts as at the origin (its ZIP may put it there), and a portal in a system
 * the member has enabled as supported (every candidate's system is in the mask), so an estimate
 * never ranks a row below where it truly belongs.
 */
function estimateRanks(rows: readonly DoctorRankRow[], query: DoctorQuery, origin: DirectoryPoint | null, audience: DoctorSearchAudience) {
  const systems = enabledPortalSystems(audience);
  return [...new Map(rows.map(row => [row.id, row])).values()].map(row => ({
    row, score: doctorNameScore(row, query), placeScore: placeScore(row, query), supported: (row.portalSystems & systems) !== 0,
    distance: !origin ? Infinity : row.latitude !== null && row.longitude !== null ? milesBetween(origin, [row.latitude, row.longitude]) : 0,
  })).filter(item => item.score > 0).sort(byRank);
}

function exactRank(row: DoctorDirectoryRow, query: DoctorQuery, origin: DirectoryPoint | null, audience: DoctorSearchAudience): Rankable<DoctorDirectoryRow> {
  const point = row.latitude !== null && row.longitude !== null ? [row.latitude, row.longitude] as const : postalCentroid(row.postalCode);
  return { row, distance: origin && point ? milesBetween(origin, point) : Infinity, placeScore: placeScore(row, query), score: doctorNameScore(row, query),
    supported: readDoctorPortalCandidates(row.portalCandidates).some(candidate => enabledEntry(candidate, audience)) };
}

/**
 * The 20 best rows, exactly as if every candidate were read: read the best estimates first, and
 * stop once the 20th row read ranks ahead of the best estimate still unread, since no unread row
 * can rank above its estimate. Usually one read of 30 rows instead of up to 600.
 */
async function readBest(estimates: readonly Rankable[], readRows: DoctorRowReader, rank: (row: DoctorDirectoryRow) => Rankable<DoctorDirectoryRow>) {
  const exact: Rankable<DoctorDirectoryRow>[] = [];
  for (let start = 0, size = FIRST_READ; start < estimates.length; start += size, size *= 2) {
    exact.push(...(await readRows(estimates.slice(start, start + size).map(item => item.row.id))).map(rank).filter(item => item.score > 0));
    exact.sort(byRank);
    const unread = estimates[start + size];
    if (!unread || exact.length >= SHOWN && byRank(exact[SHOWN - 1]!, unread) < 0) break;
  }
  return exact.slice(0, SHOWN);
}

function placeScore(row: Pick<DoctorDirectoryRow, "state" | "normalizedCity">, query: DoctorQuery) {
  return Number(Boolean(query.state) && row.state === query.state) + Number(Boolean(query.city) && row.normalizedCity === query.city);
}

/** Up to 20 local doctors for a parsed query, best first, without member state. */
export async function rankClinicalDoctors(query: DoctorQuery, near: DoctorSearchInput["near"], audience: DoctorSearchAudience): Promise<RankedDoctor[]> {
  if (query.name.length < 2) return [];
  const origin: DirectoryPoint | null = postalCentroid(query.postalCode) ?? (near ? [near.lat, near.lon] : null);
  const ranked = await readDoctorDirectory({
    name: query.name, lastName: query.lastName, state: query.state, city: query.city,
    box: origin ? { minLat: origin[0] - 2, maxLat: origin[0] + 2, minLon: origin[1] - 4, maxLon: origin[1] + 4 } : null,
  }, (ranks, readRows) => readBest(estimateRanks(ranks, query, origin, audience), readRows, row => exactRank(row, query, origin, audience)));
  return ranked.map(item => ({ discovery: discovery(item.row), score: item.score,
    distance: Number.isFinite(item.distance) ? Math.round(item.distance) : null }));
}
