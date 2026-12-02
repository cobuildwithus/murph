import {
  decodeAthenaDirectoryArtifact, readAthenaDirectoryArtifact, type AthenaDirectoryRow,
  type AthenaOrganization as Organization, type AthenaSite,
} from "./athena-directory-snapshot";
import { athenaPracticeId, buildAthenaProviderEntry } from "./athena-policy";
import { milesBetween, type DirectoryLocality, type DirectoryPoint, type LocationCell, type PostalCentroidLookup } from "./directory-geography";
import { compareNearby, searchSelectors, type NearbyRank } from "./provider-directory";
import type { AthenaProviderDirectoryEntry } from "./provider-directory-artifact";
import { clinicalLogoPath } from "./provider-logos";
import { addressKey, directoryDisplayKey, practiceDisplayNames } from "./provider-display";

let rows: AthenaDirectoryRow[] | undefined;
let byId: Map<string, AthenaDirectoryRow> | undefined;

function directoryRows() {
  return rows ??= decodeAthenaDirectoryArtifact(readAthenaDirectoryArtifact());
}

export function athenaDirectoryVersion() {
  return `athena-${readAthenaDirectoryArtifact().sourceSha256.slice(0, 16)}`;
}

const unlocatedSite: AthenaSite = ["", "", "", []];
// Names are the display names; the published spelling stays an alias, so a
// search for it still finds the practice. Addresses keep their published text,
// which both search passes match, and are cleaned only for display.
function toEntry(
  base: string, organizations: Organization[], names: readonly string[], centroid?: PostalCentroidLookup, brandName = names[0]!,
): AthenaProviderDirectoryEntry {
  const facilities = organizations.flatMap(([, sites], index) => (sites.length ? sites : [unlocatedSite]).map(([city, state, postalCode, street]) => ({
    name: names[index]!, city: city || null, state: state || null, postalCode: postalCode || null, street,
    coordinate: centroid?.(postalCode) ?? null,
  })));
  return buildAthenaProviderEntry({
    fhirBaseUrl: base,
    brandName,
    aliases: [...new Set([...names, ...organizations.map(([name]) => name)])].filter(name => name !== brandName),
    facilities,
  });
}

function displayNames(organizations: readonly Organization[]) {
  return practiceDisplayNames(organizations.map(([name]) => name), organizations.map(([, sites]) => sites.map(([city]) => city)));
}

function rowEntry([base, organizations]: AthenaDirectoryRow) {
  return toEntry(base, organizations, displayNames(organizations));
}

function rowById(id: string) {
  if (!/^athena-[0-9a-f]{20}$/u.test(id)) return undefined;
  byId ??= new Map(directoryRows().map(row => [athenaPracticeId(row[0]), row]));
  return byId.get(id);
}

export function findAthenaDirectoryEntry(id: string): AthenaProviderDirectoryEntry | null {
  const row = rowById(id);
  return row ? rowEntry(row) : null;
}

/**
 * One portal serves several practices, and search titles each result with the practice that matched. The source is
 * named for the practice picked when the portal publishes that name. Otherwise a source keeps the name it was saved
 * with, even one the directory has since renamed, and a new one takes the portal's first.
 */
export function namedAthenaPractice(
  entry: AthenaProviderDirectoryEntry, picked: string | null | undefined, saved?: string | null,
): AthenaProviderDirectoryEntry {
  const row = picked ? rowById(entry.id) : undefined;
  const names = row && row[0] === entry.fhirBaseUrl ? displayNames(row[1]) : [];
  if (row && picked && names.includes(picked)) {
    return picked === entry.brandName ? entry : toEntry(row[0], row[1], names, undefined, picked);
  }
  return saved && saved !== entry.brandName ? { ...entry, brandName: saved } : entry;
}

export function readAthenaDirectoryEntries(): readonly AthenaProviderDirectoryEntry[] {
  return directoryRows().map(rowEntry);
}

function normalize(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

type SearchInput = {
  query?: string | null;
  city?: string | null;
  state?: string | null;
  near?: LocationCell;
  locality?: DirectoryLocality;
  postalCentroid?: PostalCentroidLookup;
};
type SearchOrg = {
  base: string;
  orgs: Organization[];
  index: number;
  org: Organization;
  name: string;
  places: string[];
  allText: string;
};
type PortalMeta = { id: string; locations: number };
type Portal = { id: string; names: string[]; locations: number };
type SearchIndex = {
  orgs: SearchOrg[];
};
let searchIndex: SearchIndex | undefined;
let gridIndex: { lookup: PostalCentroidLookup; byCell: Map<string, number[]> } | undefined;
const portalMetas = new Map<string, PortalMeta>();
const portals = new Map<string, Portal>();

function pushPosting(index: Map<string, number[]>, key: string, orgIndex: number) {
  let list = index.get(key);
  if (!list) {
    list = [orgIndex];
    index.set(key, list);
  } else if (list[list.length - 1] !== orgIndex) {
    list.push(orgIndex);
  }
}

function portalMetaOf({ base, orgs }: Pick<SearchOrg, "base" | "orgs">): PortalMeta {
  let meta = portalMetas.get(base);
  if (!meta) {
    const uniquePlaces = new Set<string>();
    for (let o = 0; o < orgs.length; o += 1) {
      const sites = orgs[o]![1];
      for (let s = 0; s < sites.length; s += 1) {
        const [city, state, zip, street] = sites[s]!;
        uniquePlaces.add(normalize(`${city} ${state} ${zip} ${street.join(" ")}`));
      }
    }
    meta = { id: athenaPracticeId(base), locations: uniquePlaces.size };
    portalMetas.set(base, meta);
  }
  return meta;
}

function buildSearchIndex(): SearchIndex {
  if (searchIndex) return searchIndex;
  const orgs: SearchOrg[] = [];
  for (const [base, rowOrgs] of directoryRows()) {
    for (let index = 0; index < rowOrgs.length; index += 1) {
      const org = rowOrgs[index]!;
      const name = normalize(org[0]);
      const sites = org[1];
      const places = new Array<string>(sites.length);
      for (let s = 0; s < sites.length; s += 1) {
        const [city, state, zip, street] = sites[s]!;
        places[s] = normalize(street.length ? `${city} ${state} ${zip} ${street.join(" ")}` : `${city} ${state} ${zip}`);
      }
      const allText = ` ${places.length ? `${name} ${places.join(" ")}` : name} `;
      orgs.push({ base, orgs: rowOrgs, index, org, name, places: places.map((p) => ` ${p} `), allText });
    }
  }
  searchIndex = { orgs };
  return searchIndex;
}

function spatialGrid(index: SearchIndex, centroid: PostalCentroidLookup): Map<string, number[]> {
  if (gridIndex?.lookup === centroid) return gridIndex.byCell;
  const byCell = new Map<string, number[]>();
  for (let orgIndex = 0; orgIndex < index.orgs.length; orgIndex += 1) {
    const org = index.orgs[orgIndex]!;
    for (const site of org.org[1]) {
      const point = centroid(site[2]);
      if (!point) continue;
      const key = `${Math.floor(point[0])},${Math.floor(point[1])}`;
      pushPosting(byCell, key, orgIndex);
    }
  }
  gridIndex = { lookup: centroid, byCell };
  return byCell;
}

function candidateIndices(
  index: SearchIndex,
  tokens: readonly string[],
  selectors: Selectors,
  centroid?: PostalCentroidLookup,
): readonly number[] | null {
  if (!tokens.length && !selectors.city && !selectors.state && selectors.origin && centroid) {
    const byCell = spatialGrid(index, centroid);
    const lat0 = Math.floor(selectors.origin[0]);
    const lon0 = Math.floor(selectors.origin[1]);
    const nearby = new Set<number>();
    for (let dLat = -1; dLat <= 1; dLat += 1) {
      for (let dLon = -2; dLon <= 2; dLon += 1) {
        const bucket = byCell.get(`${lat0 + dLat},${lon0 + dLon}`);
        if (!bucket) continue;
        for (const orgIndex of bucket) nearby.add(orgIndex);
      }
    }
    return [...nearby];
  }
  return null;
}

// Display names, the entry id and the location count, worked out once for a portal that matched a search.
function portalOf(org: SearchOrg): Portal {
  let portal = portals.get(org.base);
  if (!portal) {
    const meta = portalMetaOf(org);
    portal = { id: meta.id, names: displayNames(org.orgs), locations: meta.locations };
    portals.set(org.base, portal);
  }
  return portal;
}

/** How many distinct published locations a searched portal covers, for ordering ties. */
export function athenaLocationCount(base: string): number {
  return portals.get(base)?.locations ?? portalMetas.get(base)?.locations ?? 0;
}

type PreliminaryMatch = {
  org: SearchOrg;
  score: number;
  miles: number;
  hasLogo: number;
  locations: number;
  site?: AthenaSite;
};
type Match = { org: SearchOrg; score: number; miles: number; rank: NearbyRank; name: string; site?: AthenaSite };

function matchedNameScore(name: string, query: string) {
  // Sum identity, facility and token matches in the same order as the shared ranker.
  if (name === query) return 155;
  if (name.startsWith(query)) return 115;
  if (name.includes(query)) return 90;
  return 55;
}

function comparePreliminaryBucket(a: PreliminaryMatch, b: PreliminaryMatch) {
  return b.score - a.score
    || (Math.round(a.miles) - Math.round(b.miles) || 0)
    || b.hasLogo - a.hasLogo
    || b.locations - a.locations;
}

function compareMatch(a: Match, b: Match) {
  return b.score - a.score || compareNearby(a, b) || a.org.org[0].localeCompare(b.org.org[0]) || a.org.base.localeCompare(b.org.base);
}

type Selectors = ReturnType<typeof searchSelectors>;

function containsAllTokens(paddedText: string, matchTokens: readonly string[]): boolean {
  for (let i = 0; i < matchTokens.length; i += 1) {
    if (!paddedText.includes(matchTokens[i]!)) return false;
  }
  return true;
}

function siteLocationScore(site: AthenaSite, city: string, state: string): number {
  return (city && normalize(site[0]) === city ? 25 : 0) + (state && normalize(site[1]) === state ? 15 : 0);
}

function missingNameTokens(name: string, matchTokens: readonly string[]): string[] | null {
  const paddedName = ` ${name} `;
  let absent: string[] | null = null;
  for (let i = 0; i < matchTokens.length; i += 1) {
    const token = matchTokens[i]!;
    if (!paddedName.includes(token)) {
      absent ??= [];
      absent.push(token);
    }
  }
  return absent;
}

function bestMatchingSite(
  org: SearchOrg,
  absent: readonly string[] | null,
  nameScore: number,
  selectors: Selectors,
  distanceFor: (zip: string) => number,
) {
  const { city, state, hasText } = selectors;
  let score = nameScore;
  let distance = Infinity;
  let best: AthenaSite | undefined;
  const sites = org.org[1];
  for (let i = 0; i < sites.length; i += 1) {
    const site = sites[i]!;
    const addressScore = absent && containsAllTokens(org.places[i]!, absent) ? 55 : 0;
    const relevance = selectors.inLocality ? Number(selectors.inLocality(site[0], site[1]))
      : Math.max(nameScore, addressScore) + siteLocationScore(site, city, state);
    if (relevance < score || (hasText && !relevance)) continue;
    const siteMiles = distanceFor(site[2]);
    if (!best || relevance > score || siteMiles < distance) best = site;
    distance = relevance > score ? siteMiles : Math.min(distance, siteMiles);
    score = relevance;
  }
  return { score, distance, best };
}

function matchOrganization(
  org: SearchOrg, matchTokens: readonly string[], selectors: Selectors, distanceFor: (zip: string) => number,
): PreliminaryMatch | null {
  const { query, city, state, hasText, origin } = selectors;
  if (matchTokens.length && !city && !state && !containsAllTokens(org.allText, matchTokens)) return null;
  const absent = missingNameTokens(org.name, matchTokens);
  const nameScore = query && !absent ? matchedNameScore(org.name, query) : 0;
  const { score, distance, best } = bestMatchingSite(org, absent, nameScore, selectors, distanceFor);
  if ((hasText && !score) || (!hasText && origin && distance > 50)) return null;
  const meta = portalMetaOf(org);
  const hasLogo = clinicalLogoPath(meta.id, org.org[0]) ? 1 : 0;
  return { org, score, miles: distance, hasLogo, locations: meta.locations, site: best };
}

function finalizeMatch(match: PreliminaryMatch): Match {
  const portal = portalOf(match.org);
  const name = portal.names[match.org.index]!;
  const rank: NearbyRank = [clinicalLogoPath(portal.id, name) ? 1 : 0, portal.locations];
  return { org: match.org, score: match.score, miles: match.miles, rank, name, site: match.site };
}

function distancesFrom(origin: DirectoryPoint | null, centroid?: PostalCentroidLookup) {
  if (!origin || !centroid) return () => Infinity;
  const distances = new Map<string, number>();
  return (zip: string) => {
    const cached = distances.get(zip);
    if (cached !== undefined) return cached;
    const point = centroid(zip);
    const distance = point ? milesBetween(origin, point) : Infinity;
    distances.set(zip, distance);
    return distance;
  };
}

export function searchAthenaDirectoryCandidates(input: SearchInput): readonly AthenaProviderDirectoryEntry[] {
  const index = buildSearchIndex();
  const selectors = searchSelectors(input);
  const tokens = selectors.query.split(" ").filter(Boolean);
  const matchTokens = tokens.map((token) => (token.length <= 2 ? ` ${token} ` : token));
  const distanceFor = distancesFrom(selectors.origin, input.postalCentroid);
  const candidates = candidateIndices(index, tokens, selectors, input.postalCentroid);
  const winners = new Map<string, PreliminaryMatch>();
  const inspectOrg = (org: SearchOrg) => {
    const match = matchOrganization(org, matchTokens, selectors, distanceFor);
    if (!match) return;
    const previous = winners.get(org.base);
    if (!previous) {
      winners.set(org.base, match);
      return;
    }
    const bucketDiff = comparePreliminaryBucket(match, previous);
    if (bucketDiff < 0) {
      winners.set(org.base, match);
    } else if (bucketDiff === 0 && compareMatch(finalizeMatch(match), finalizeMatch(previous)) < 0) {
      winners.set(org.base, match);
    }
  };
  if (candidates === null) {
    for (const org of index.orgs) inspectOrg(org);
  } else {
    for (const orgIndex of candidates) inspectOrg(index.orgs[orgIndex]!);
  }
  const preliminary = [...winners.values()].sort(comparePreliminaryBucket);
  // Only expand display names for the top buckets needed to fill the 40-practice window,
  // preserving exact tie-breaking within every included bucket.
  const kept: Match[] = [];
  const seen = new Set<string>();
  let cursor = 0;
  while (cursor < preliminary.length && kept.length < 40) {
    const head = preliminary[cursor]!;
    let end = cursor + 1;
    while (end < preliminary.length && comparePreliminaryBucket(head, preliminary[end]!) === 0) {
      end += 1;
    }
    const bucket = preliminary.slice(cursor, end).map(finalizeMatch).sort(compareMatch);
    for (const match of bucket) {
      const [city, state, zip, street] = match.site ?? unlocatedSite;
      const key = street.some(line => line.trim())
        ? directoryDisplayKey(portalOf(match.org).names[0], match.name, addressKey(street, city, state, zip)) : null;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      kept.push(match);
      if (kept.length === 40) break;
    }
    cursor = end;
  }
  // The shared vendor ranker returns twenty portals. Pass twice that limit and only expand the winning organization per portal.
  return kept.map(({ org, name }) => toEntry(org.base, [org.org], [name], input.postalCentroid));
}
