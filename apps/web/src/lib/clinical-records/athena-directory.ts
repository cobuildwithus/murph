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
  return s.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();
}

type SearchInput = {
  query?: string | null;
  city?: string | null;
  state?: string | null;
  near?: LocationCell;
  locality?: DirectoryLocality;
  postalCentroid?: PostalCentroidLookup;
};
type SearchOrg = { base: string; orgs: Organization[]; index: number; org: Organization; name: string; places: string[] };
type Portal = { id: string; names: string[]; locations: number };
let searchIndex: SearchOrg[] | undefined;
const portals = new Map<string, Portal>();

function searchOrganizations() {
  // Normalize each public name and address once. Keep references to the compact rows until a result needs expansion.
  return searchIndex ??= directoryRows().flatMap(([base, orgs]) => orgs.map((org, index) => ({
    base, orgs, index, org, name: normalize(org[0]),
    places: org[1].map(([city, state, zip, street]) => normalize([city, state, zip, ...street].join(" "))),
  })));
}

// Display names, the entry id and the location count, worked out once for a portal that matched a search.
function portalOf({ base, orgs }: SearchOrg): Portal {
  let portal = portals.get(base);
  if (!portal) {
    const places = new Set(orgs.flatMap(([, sites]) => sites.map(site => normalize(site.flat().join(" ")))));
    portal = { id: athenaPracticeId(base), names: displayNames(orgs), locations: places.size };
    portals.set(base, portal);
  }
  return portal;
}

/** How many distinct published locations a searched portal covers, for ordering ties. */
export function athenaLocationCount(base: string): number {
  return portals.get(base)?.locations ?? 0;
}

function hasToken(text: string, token: string) {
  return token.length > 2 ? text.includes(token) : ` ${text} `.includes(` ${token} `);
}

type Match = { org: SearchOrg; score: number; miles: number; rank: NearbyRank; name: string; site?: AthenaSite };

function matchedNameScore(name: string, query: string) {
  // Sum identity, facility and token matches in the same order as the shared ranker.
  if (name === query) return 155;
  if (name.startsWith(query)) return 115;
  if (name.includes(query)) return 90;
  return 55;
}

function compareMatch(a: Match, b: Match) {
  return b.score - a.score || compareNearby(a, b) || a.org.org[0].localeCompare(b.org.org[0]) || a.org.base.localeCompare(b.org.base);
}

type Selectors = ReturnType<typeof searchSelectors>;

function locationScore(site: AthenaSite, city: string, state: string) {
  const cityScore = city && normalize(site[0]) === city ? 25 : 0;
  const stateScore = state && normalize(site[1]) === state ? 15 : 0;
  return cityScore + stateScore;
}

function matchOrganization(
  org: SearchOrg, tokens: readonly string[], selectors: Selectors, distanceFor: (zip: string) => number,
): Match | null {
  const { query, city, state, hasText, origin } = selectors;
  const absent = tokens.filter(t => !hasToken(org.name, t));
  const nameScore = query && !absent.length ? matchedNameScore(org.name, query) : 0;
  let score = nameScore;
  let distance = Infinity;
  let best: AthenaSite | undefined;
  for (const [i, site] of org.org[1].entries()) {
    const text = org.places[i]!;
    const addressScore = absent.length && absent.every(t => hasToken(text, t)) ? 55 : 0;
    const relevance = selectors.inLocality ? Number(selectors.inLocality(site[0], site[1]))
      : Math.max(nameScore, addressScore) + locationScore(site, city, state);
    if (relevance < score || (hasText && !relevance)) continue;
    const siteMiles = distanceFor(site[2]);
    if (!best || relevance > score || siteMiles < distance) best = site;
    distance = relevance > score ? siteMiles : Math.min(distance, siteMiles);
    score = relevance;
  }
  if ((hasText && !score) || (!hasText && origin && distance > 50)) return null;
  const portal = portalOf(org);
  const name = portal.names[org.index]!;
  const rank: NearbyRank = [clinicalLogoPath(portal.id, name) ? 1 : 0, portal.locations];
  return { org, score, miles: distance, rank, name, site: best };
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
  const selectors = searchSelectors(input);
  const tokens = selectors.query.split(" ").filter(Boolean);
  const distanceFor = distancesFrom(selectors.origin, input.postalCentroid);
  const winners = new Map<string, Match>();
  for (const org of searchOrganizations()) {
    const match = matchOrganization(org, tokens, selectors, distanceFor);
    if (!match) continue;
    const previous = winners.get(org.base);
    if (!previous || compareMatch(match, previous) < 0) winners.set(org.base, match);
  }
  // The shared vendor ranker returns twenty portals. Pass twice that limit and only expand the winning organization per portal.
  return distinctPractices([...winners.values()].sort(compareMatch), 40)
    .map(({ org, name }) => toEntry(org.base, [org.org], [name], input.postalCentroid));
}

// Two portals under one brand can publish the same practice, and a search can match it at the same street address on
// both: the rows would read the same. Keep the higher-ranked one and refill the window. Different brands listing one
// place, such as a nursing home their doctors visit, stay apart, and so does a match without a street address.
function distinctPractices(matches: readonly Match[], limit: number) {
  const seen = new Set<string>();
  const kept: Match[] = [];
  for (const match of matches) {
    const [city, state, zip, street] = match.site ?? unlocatedSite;
    const key = street.some(line => line.trim())
      ? directoryDisplayKey(portalOf(match.org).names[0], match.name, addressKey(street, city, state, zip)) : null;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    kept.push(match);
    if (kept.length === limit) break;
  }
  return kept;
}
