import {
  decodeAthenaDirectoryArtifact, readAthenaDirectoryArtifact, type AthenaDirectoryRow,
  type AthenaOrganization as Organization, type AthenaSite,
} from "./athena-directory-snapshot";
import { athenaPracticeId, buildAthenaProviderEntry } from "./athena-policy";
import { milesBetween, type DirectoryPoint, type LocationCell, type PostalCentroidLookup } from "./directory-geography";
import { searchSelectors } from "./provider-directory";
import type { AthenaProviderDirectoryEntry } from "./provider-directory-artifact";

let rows: AthenaDirectoryRow[] | undefined;
let byId: Map<string, AthenaDirectoryRow> | undefined;

function directoryRows() {
  return rows ??= decodeAthenaDirectoryArtifact(readAthenaDirectoryArtifact());
}

export function athenaDirectoryVersion() {
  return `athena-${readAthenaDirectoryArtifact().sourceSha256.slice(0, 16)}`;
}

const unlocatedSite: AthenaSite = ["", "", "", []];
function toEntry(
  base: string, organizations: Organization[], centroid?: PostalCentroidLookup, brandName = organizations[0]![0],
): AthenaProviderDirectoryEntry {
  return buildAthenaProviderEntry({
    fhirBaseUrl: base,
    brandName,
    aliases: organizations.map(([name]) => name).filter(name => name !== brandName),
    facilities: organizations.flatMap(([name, sites]) => (sites.length ? sites : [unlocatedSite]).map(([city, state, postalCode, street]) => ({
      name, city: city || null, state: state || null, postalCode: postalCode || null, street,
      coordinate: centroid?.(postalCode) ?? null,
    }))),
  });
}

export function findAthenaDirectoryEntry(id: string): AthenaProviderDirectoryEntry | null {
  if (!/^athena-[0-9a-f]{20}$/u.test(id)) return null;
  byId ??= new Map(directoryRows().map(row => [athenaPracticeId(row[0]), row]));
  const row = byId.get(id);
  return row ? toEntry(...row) : null;
}

export function readAthenaDirectoryEntries(): readonly AthenaProviderDirectoryEntry[] {
  return directoryRows().map(row => toEntry(...row));
}

function normalize(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();
}

type SearchInput = {
  query?: string | null;
  city?: string | null;
  state?: string | null;
  near?: LocationCell;
  postalCentroid?: PostalCentroidLookup;
};
type SearchOrg = { base: string; brandName: string; org: Organization; name: string; places: string[] };
let searchIndex: SearchOrg[] | undefined;

function searchOrganizations() {
  // Normalize each public name and address once. Keep references to the compact rows until a result needs expansion.
  return searchIndex ??= directoryRows().flatMap(([base, orgs]) => orgs.map(org => ({
    base, brandName: orgs[0]![0], org, name: normalize(org[0]),
    places: org[1].map(([city, state, zip, street]) => normalize([city, state, zip, ...street].join(" "))),
  })));
}

function hasToken(text: string, token: string) {
  return token.length > 2 ? text.includes(token) : ` ${text} `.includes(` ${token} `);
}

type Match = { org: SearchOrg; score: number; miles: number };

function matchedNameScore(name: string, query: string) {
  // Sum identity, facility and token matches in the same order as the shared ranker.
  if (name === query) return 155;
  if (name.startsWith(query)) return 115;
  if (name.includes(query)) return 90;
  return 55;
}

function compareMatch(a: Match, b: Match) {
  return b.score - a.score || a.miles - b.miles || a.org.brandName.localeCompare(b.org.brandName) || a.org.org[0].localeCompare(b.org.org[0]) || a.org.base.localeCompare(b.org.base);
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
  for (const [i, site] of org.org[1].entries()) {
    const text = org.places[i]!;
    const addressScore = absent.length && absent.every(t => hasToken(text, t)) ? 55 : 0;
    const relevance = Math.max(nameScore, addressScore) + locationScore(site, city, state);
    if (relevance < score || (hasText && !relevance)) continue;
    const siteMiles = distanceFor(site[2]);
    distance = relevance > score ? siteMiles : Math.min(distance, siteMiles);
    score = relevance;
  }
  if ((hasText && !score) || (!hasText && origin && distance > 50)) return null;
  return { org, score, miles: distance };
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
  return [...winners.values()].sort(compareMatch).slice(0, 40).map(({ org }) => toEntry(org.base, [org.org], input.postalCentroid, org.brandName));
}
