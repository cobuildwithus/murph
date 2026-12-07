import "server-only";
import type { DirectoryLocality, LocationCell } from "./directory-geography";

import { createHash } from "node:crypto";
import { getPrisma } from "../prisma";
import { epicPortalAccessRank } from "./epic-import-config";
import { oracleSandboxEnabledFor, oracleSearchEnabled, ORACLE_SANDBOX_ENTRY } from "./oracle-integration";
import { countedSourceFilter } from "./source-state";
import directoryArtifact from "./provider-directory.v2.json";
import {
  normalizeClinicalProviderDirectoryEntryId,
  parseClinicalProviderDirectory,
  searchClinicalProviderDirectorySnapshot,
  type ClinicalProviderDirectory,
  type ClinicalProviderDirectoryEntry,
  type ClinicalProviderSourceSystem,
} from "./provider-directory";

import { athenaLocationCount, findAthenaDirectoryEntry, searchAthenaDirectoryCandidates } from "./athena-directory";
import { ATHENA_PREVIEW_ENTRY, athenaStartsEnabled } from "./athena-integration";
import { clinicalLogoPath } from "./provider-logos";

let clinicalProviderDirectory: ClinicalProviderDirectory | null = null;
let clinicalProviderById: Map<string, ClinicalProviderDirectoryEntry> | null = null;
let epicPreferredSiblingByBase: Map<string, ClinicalProviderDirectoryEntry> | null = null;
const fhirBaseHashCache = new Map<string, string>();

export function hashClinicalFhirBaseUrl(fhirBaseUrl: string): string {
  let hash = fhirBaseHashCache.get(fhirBaseUrl);
  if (!hash) {
    hash = createHash("sha256").update(fhirBaseUrl).digest("hex");
    fhirBaseHashCache.set(fhirBaseUrl, hash);
  }
  return hash;
}

export function readClinicalProviderDirectory(): ClinicalProviderDirectory {
  if (!clinicalProviderDirectory) {
    clinicalProviderDirectory = parseClinicalProviderDirectory(directoryArtifact);
    clinicalProviderById = new Map(clinicalProviderDirectory.entries.map((entry) => [entry.id, entry]));
    epicPreferredSiblingByBase = null;
  }
  return clinicalProviderDirectory;
}

export function resolvePreferredEpicSibling(
  entry: ClinicalProviderDirectoryEntry,
): ClinicalProviderDirectoryEntry {
  if (entry.sourceSystem !== "epic-fhir") return entry;
  const directory = readClinicalProviderDirectory();
  if (!epicPreferredSiblingByBase) {
    const preferred = new Map<string, ClinicalProviderDirectoryEntry>();
    for (const candidate of directory.entries) {
      if (candidate.sourceSystem !== "epic-fhir") continue;
      const existing = preferred.get(candidate.fhirBaseUrl);
      if (!existing || epicPortalAccessRank(candidate) > epicPortalAccessRank(existing)) {
        preferred.set(candidate.fhirBaseUrl, candidate);
      }
    }
    epicPreferredSiblingByBase = preferred;
  }
  return epicPreferredSiblingByBase.get(entry.fhirBaseUrl) ?? entry;
}

export function resolveClinicalProviderDirectoryEntry(
  entryId: string, memberId?: string,
): ClinicalProviderDirectoryEntry | null {
  const normalizedId = normalizeClinicalProviderDirectoryEntryId(entryId);
  if (normalizedId === ORACLE_SANDBOX_ENTRY.id) {
    return memberId && oracleSandboxEnabledFor(memberId) ? ORACLE_SANDBOX_ENTRY : null;
  }
  if (normalizedId === ATHENA_PREVIEW_ENTRY.id) {
    return memberId && athenaStartsEnabled(memberId, true) ? ATHENA_PREVIEW_ENTRY : null;
  }
  if (!normalizedId) return null;
  if (/^athena-[0-9a-f]{20}$/u.test(normalizedId)) {
    return memberId && athenaStartsEnabled(memberId) ? findAthenaDirectoryEntry(normalizedId) : null;
  }
  readClinicalProviderDirectory();
  return clinicalProviderById?.get(normalizedId) ?? null;
}

// A tie at the same distance favors a place the member can recognize by its logo, then a bigger one.
function searchTieRank(entry: ClinicalProviderDirectoryEntry) {
  const locations = entry.sourceSystem === "athena-fhir" ? athenaLocationCount(entry.fhirBaseUrl) : entry.facilities.length;
  return [clinicalLogoPath(entry.id, entry.brandName) ? 1 : 0, locations] as const;
}

/** The portal an id names and its other registrations; none when the id is gone or not this member's to see. */
function pinnedEntries(providerId: string, memberId: string | undefined): ClinicalProviderDirectoryEntry[] {
  const entry = resolveClinicalProviderDirectoryEntry(providerId, memberId);
  if (!entry) return [];
  return [entry, ...readClinicalProviderDirectory().entries
    .filter(sibling => sibling !== entry && sibling.fhirBaseUrl === entry.fhirBaseUrl)];
}

export async function searchClinicalProviderDirectory(input: {
  city?: string | null;
  includeDistance?: boolean;
  locality?: DirectoryLocality;
  near?: LocationCell;
  /** Only this portal's current row, or none when the id is gone or its vendor is off for this reader. */
  providerId?: string;
  query?: string | null;
  state?: string | null;
}, memberId?: string, readerSources: readonly ClinicalProviderSourceSystem[] = ["epic-fhir"]) {
  const directory = readClinicalProviderDirectory();
  const sourceSystems = readerSources.filter(source => {
    if (source === "athena-fhir") return memberId !== undefined && athenaStartsEnabled(memberId);
    return source !== "cerner-fhir" || oracleSearchEnabled();
  });
  // Loaded on the first search, so routes that only resolve an entry never parse the ZIP table.
  const { postalCentroid } = await import("./postal-centroids");
  const pinned = input.providerId === undefined ? null : pinnedEntries(input.providerId, memberId);
  const selected = { ...directory, entries: pinned ?? (sourceSystems.includes("athena-fhir")
    ? [...directory.entries, ...searchAthenaDirectoryCandidates({ ...input, postalCentroid })] : directory.entries) };
  // A pinned portal is searched by its own name among its own registrations, so rank and the cap cannot hide it.
  const result = searchClinicalProviderDirectorySnapshot(selected, {
    ...input, ...(pinned?.[0] && { query: pinned[0].brandName }),
    postalCentroid, grouped: memberId !== undefined, accessRank: epicPortalAccessRank, sourceSystems, tieRank: searchTieRank,
  });
  if (memberId === undefined || !result.providers.length) return result;
  const matchingIds = new Set(result.providers.map(provider => provider.id));
  const hashesById = new Map(selected.entries.filter(entry => matchingIds.has(entry.id))
    .map(entry => [entry.id, hashClinicalFhirBaseUrl(entry.fhirBaseUrl)]));
  const hashes = result.providers.map(provider => hashesById.get(provider.id)!);
  const connections = await getPrisma().clinicalRecordConnection.findMany({
    where: { ...countedSourceFilter(memberId), fhirBaseHash: { in: hashes } },
    select: { fhirBaseHash: true, displayName: true },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }], take: 100,
  });
  result.providers.forEach((provider, index) => {
    const match = connections.find(connection => connection.fhirBaseHash === hashes[index]);
    if (match) provider.possiblyIncludedThrough = match.displayName;
  });
  return result;
}
