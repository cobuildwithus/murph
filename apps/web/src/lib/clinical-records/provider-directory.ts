import { milesBetween, type DirectoryLocality, type DirectoryPoint, type LocationCell, type PostalCentroidLookup } from "./directory-geography";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import type {
  ClinicalProviderFacilityContract,
  ClinicalProviderSearchResultContract,
} from "./client-contracts";
import {
  EPIC_ACQUISITION_POLICY,
  EPIC_BETA_REQUESTED_BASE_SCOPES,
  EPIC_BETA_RESOURCE_TYPES,
} from "./epic-policy";
import {
  ORACLE_ACQUISITION_POLICY,
  ORACLE_INTEGRATION_ID,
  ORACLE_RESOURCE_TYPES,
} from "./oracle-policy";
import {
  parseProviderDirectoryArtifact,
  type ClinicalProviderDirectory,
  type ClinicalProviderDirectoryEntry,
  type ClinicalProviderFacility,
  type ClinicalProviderSourceSystem,
  type OwnedDirectoryPolicy,
} from "./provider-directory-artifact";
import { cleanPlaceText, cleanProviderName, cleanStateCode, cleanStreetLines } from "./provider-display";

export {
  CLINICAL_PROVIDER_DIRECTORY_SCHEMA,
  type ClinicalProviderClientIdEnvironmentKey,
  type ClinicalProviderDirectory,
  type ClinicalProviderDirectoryEntry,
  type ClinicalProviderFacility,
  type ClinicalProviderSourceSystem,
  type EpicProviderDirectoryEntry,
  type OracleProviderDirectoryEntry,
} from "./provider-directory-artifact";

const MAX_PROVIDER_RESULTS = 20;
const MAX_SEARCH_TEXT_LENGTH = 120;
// A street type after the first word marks "12401 Hospital Drive" as an address, while "St Luke's 83702" keeps its ZIP.
const STREET_TYPE_WORDS = new Set([
  "ave", "avenue", "blvd", "boulevard", "box", "cir", "circle", "ct", "court", "dr", "drive", "hwy", "highway",
  "lane", "ln", "parkway", "pike", "pkwy", "rd", "road", "route", "rte", "st", "ste", "street", "suite", "ter",
  "terrace", "trail", "trl",
]);

// Server-owned policies an artifact may carry. An artifact lists only the ones it uses.
const OWNED_DIRECTORY_POLICIES: readonly OwnedDirectoryPolicy[] = [
  { policy: EPIC_ACQUISITION_POLICY, requestedBaseScopes: EPIC_BETA_REQUESTED_BASE_SCOPES, resourceTypes: EPIC_BETA_RESOURCE_TYPES },
  {
    integration: ORACLE_INTEGRATION_ID, policy: ORACLE_ACQUISITION_POLICY,
    requestedBaseScopes: ORACLE_ACQUISITION_POLICY.requestedBaseScopes, resourceTypes: ORACLE_RESOURCE_TYPES,
  },
];

export function parseClinicalProviderDirectory(value: unknown): ClinicalProviderDirectory {
  return parseProviderDirectoryArtifact(value, OWNED_DIRECTORY_POLICIES);
}

export type ClinicalProviderSearchResult = ClinicalProviderSearchResultContract;

export function buildEpicProviderDirectoryEntryId(brandIdentifier: string): string {
  const normalized = brandIdentifier
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");
  if (!normalized || normalized.length > 95) {
    throw new ContractValidationError("Epic brand identifier cannot produce a valid provider id.");
  }
  return `epic-${normalized}`;
}

interface DirectorySearchInput {
  grouped?: boolean;
  includeDistance?: boolean;
  /** Discovery is restricted to facilities in this city and state. */
  locality?: DirectoryLocality;
  near?: LocationCell;
  // Resolves a ZIP in the query. Without it a ZIP is ordinary search text.
  postalCentroid?: PostalCentroidLookup;
  accessRank?: (entry: ClinicalProviderDirectoryEntry) => number;
  /** Orders results at the same rounded distance: a logo first, then more locations. */
  tieRank?: (entry: ClinicalProviderDirectoryEntry) => NearbyRank;
  city?: string | null;
  query?: string | null;
  /** Vendors this reader accepts. Filtering precedes ranking, grouping and the result cap. */
  sourceSystems?: readonly ClinicalProviderSourceSystem[];
  state?: string | null;
}

// A five-digit token is a ZIP when it is the whole query, or one end of an otherwise word-only query that is not a street address.
function readQueryZip(text: string): string | null {
  const tokens = text.split(/[^A-Za-z0-9-]+/u).filter(Boolean);
  const at = [0, tokens.length - 1].find(index => /^\d{5}(?:-\d{4})?$/u.test(tokens[index] ?? ""));
  if (at === undefined) return null;
  const words = tokens.filter((_, index) => index !== at).map(word => word.toLowerCase());
  if (words.some(word => /\d/u.test(word)) || words.slice(1).some(word => STREET_TYPE_WORDS.has(word))) return null;
  return tokens[at]!;
}

export type NearbyRank = readonly [hasLogo: number, locations: number];

/**
 * Members read whole miles, so places the same rounded distance away tie. A
 * tie puts a place with a logo first, then the one with more locations, then
 * orders by name. Exact distance only breaks a remaining tie.
 */
export function compareNearby(
  left: { miles: number; rank: NearbyRank; name: string },
  right: { miles: number; rank: NearbyRank; name: string },
): number {
  return (Math.round(left.miles) - Math.round(right.miles) || 0)
    || right.rank[0] - left.rank[0] || right.rank[1] - left.rank[1]
    || left.name.localeCompare(right.name) || (left.miles - right.miles || 0);
}

export function searchSelectors(input: DirectorySearchInput) {
  const text = input.query?.slice(0, MAX_SEARCH_TEXT_LENGTH) ?? "";
  const zip = input.postalCentroid ? readQueryZip(text) : null;
  const zipPoint = zip ? input.postalCentroid!(zip) : null;
  const origin: DirectoryPoint | null = zipPoint ?? (input.near ? [input.near.lat, input.near.lon] : null);
  const query = normalizeSearchText(zipPoint && zip ? text.replace(zip, " ") : text);
  const city = normalizeSearchText(input.city);
  const state = normalizeSearchText(input.state);
  const locality = input.locality;
  const localCity = locality?.city.normalize().toLowerCase();
  const inLocality = locality && ((facilityCity: string | null, facilityState: string | null) =>
    facilityState?.trim().toUpperCase() === locality.state && facilityCity?.trim().normalize().toLowerCase() === localCity);
  return { origin, city, query, state, inLocality, hasText: Boolean(query || city || state || locality) };
}

type SearchSelectors = Pick<ReturnType<typeof searchSelectors>, "city" | "query" | "state" | "inLocality">;

export function searchClinicalProviderDirectorySnapshot(
  directory: ClinicalProviderDirectory,
  input: DirectorySearchInput,
): {
  directoryVersion: string;
  providers: ClinicalProviderSearchResult[];
} {
  const selectors = searchSelectors(input);
  const { origin, hasText } = selectors;
  const sourceSystems = new Set(input.sourceSystems ?? ["epic-fhir"]);
  const entries = directory.entries.filter((entry) => sourceSystems.has(entry.sourceSystem));
  const portalSiblingsMatter = Boolean(input.grouped && input.accessRank);
  const scored: { entry: ClinicalProviderDirectoryEntry }[] = [];
  const results: ClinicalProviderSearchResult[] = [];
  const byBase = new Map<string, ClinicalProviderSearchResult>();
  const tieRank = input.tieRank ?? facilityCountRank;
  for (const [score, tierEntries] of scoreTiers(entries, selectors)) {
    // Distance orders brands within a relevance tier. After the results fill,
    // only a returned portal's later siblings still need it, for portal selection.
    const settled = results.length === MAX_PROVIDER_RESULTS;
    const tier = tierEntries.map(entry => {
      const needed = origin && (!hasText || score > 0)
        && (!settled || (portalSiblingsMatter && byBase.has(entry.fhirBaseUrl)));
      const ranked = needed ? rankFacilities({ ...selectors, entry }, origin) : undefined;
      return { entry, ranked, miles: ranked?.[0]?.miles ?? Infinity, rank: tieRank(entry), name: entry.brandName };
    }).sort(compareNearby);
    scored.push(...tier);
    if (settled || (!score && hasText)) continue;
    for (const candidate of tier) {
      const { entry } = candidate;
      if (origin && !hasText && !candidate.ranked?.length) continue;
      if (input.grouped && byBase.has(entry.fhirBaseUrl)) continue;
      const ranked = (candidate.ranked ?? rankFacilities({ ...selectors, entry }, null)).slice(0, 8);
      const result = toResult(entry, ranked, input);
      results.push(result);
      byBase.set(entry.fhirBaseUrl, result);
      if (results.length === MAX_PROVIDER_RESULTS) break;
    }
  }
  if (input.grouped) {
    if (input.accessRank) selectPortalBrands(scored, byBase, input.accessRank);
    addSharedPlaces(entries, byBase);
  }
  return { directoryVersion: directory.version, providers: results.map(readableNames) };
}

function facilityCountRank(entry: ClinicalProviderDirectoryEntry): NearbyRank {
  return [0, entry.facilities.length];
}

// Cleanup can add a separator or split a line, so every field is held to the length readers accept.
function fit<T extends string | null>(text: T, max: number): T {
  return (text && text.length > max ? text.slice(0, max).trimEnd() : text) as T;
}

function streetLines(lines: readonly string[]) {
  const kept = lines.length > 4 ? [...lines.slice(0, 3), lines.slice(3).join(", ")] : lines;
  return kept.map(line => fit(line, 180));
}

function toResult(
  entry: ClinicalProviderDirectoryEntry,
  ranked: readonly { facility: ClinicalProviderFacility; miles: number }[],
  input: DirectorySearchInput,
): ClinicalProviderSearchResult {
  const result: ClinicalProviderSearchResult = {
    brandName: entry.brandName, id: entry.id, sourceSystem: entry.sourceSystem,
    facilities: ranked.map(({ facility }) => publicFacility(facility)),
  };
  if (input.grouped) result.matchedFacility = matchedPlace(ranked[0], input.includeDistance);
  return result;
}

function readableNames(result: ClinicalProviderSearchResult): ClinicalProviderSearchResult {
  const readable = (name: string) => fit(cleanProviderName(name), 160) || name;
  const sharedPlaces = result.sharedPlaces && [...new Set(result.sharedPlaces.map(readable))];
  return { ...result, brandName: readable(result.brandName), ...(sharedPlaces ? { sharedPlaces } : {}) };
}

// Highest relevance first, keeping directory order within each tier.
function scoreTiers(
  entries: readonly ClinicalProviderDirectoryEntry[],
  selectors: SearchSelectors,
) {
  const tokens = selectors.query ? selectors.query.split(" ").filter(Boolean) : [];
  const matchTokens = tokens.map((token) => (token.length <= 2 ? ` ${token} ` : token));
  const partialQueryAllowed = tokens.every((token) => token.length > 2);
  const tiers = new Map<number, ClinicalProviderDirectoryEntry[]>();
  for (const entry of entries) {
    const score = scoreDirectoryEntry({ ...selectors, entry, matchTokens, partialQueryAllowed });
    const tier = tiers.get(score);
    if (tier) tier.push(entry);
    else tiers.set(score, [entry]);
  }
  return [...tiers].sort(([left], [right]) => right - left);
}

// Keep the matched facility and portal order, even when another brand owns the preferred registration.
function selectPortalBrands(
  scored: readonly { entry: ClinicalProviderDirectoryEntry }[],
  byBase: ReadonlyMap<string, ClinicalProviderSearchResult>,
  accessRank: (entry: ClinicalProviderDirectoryEntry) => number,
) {
  const ranks = new Map<string, number>();
  for (const { entry } of scored) {
    const result = byBase.get(entry.fhirBaseUrl);
    if (!result) continue;
    const rank = accessRank(entry);
    if (rank <= (ranks.get(entry.fhirBaseUrl) ?? -Infinity)) continue;
    ranks.set(entry.fhirBaseUrl, rank);
    result.id = entry.id;
    result.brandName = entry.brandName;
    result.sourceSystem = entry.sourceSystem;
  }
}

function addSharedPlaces(
  entries: readonly ClinicalProviderDirectoryEntry[],
  byBase: ReadonlyMap<string, ClinicalProviderSearchResult>,
) {
  for (const entry of entries) {
    const group = byBase.get(entry.fhirBaseUrl);
    if (!group || group.id === entry.id || group.brandName === entry.brandName) continue;
    const places = group.sharedPlaces ?? [];
    if (places.length < 8 && !places.includes(entry.brandName)) group.sharedPlaces = [...places, entry.brandName];
  }
}

function publicFacility({ city, name, postalCode, state }: ClinicalProviderFacility): ClinicalProviderFacilityContract {
  return { city: fit(cleanPlaceText(city), 120), name: name && (fit(cleanProviderName(name), 180) || name), postalCode,
    state: fit(cleanStateCode(state), 80) };
}

function matchedPlace(best: { facility: ClinicalProviderFacility; miles: number } | undefined, includeDistance?: boolean) {
  if (!best) return null;
  const { facility, miles } = best;
  const street = streetLines(cleanStreetLines(facility.street));
  return {
    ...publicFacility(facility),
    ...(street.length ? { street } : {}),
    ...(includeDistance && Number.isFinite(miles) ? { approximateDistanceMiles: Math.round(miles) } : {}),
  };
}

function facilityFields(facility: ClinicalProviderFacility) {
  return [facility.name, facility.city, facility.state, facility.postalCode, ...facility.aliases ?? [], ...facility.street ?? []];
}

interface PreparedFacility {
  city: string;
  fields: readonly string[];
  fieldsText: string;
  searchFields: readonly string[];
  searchFieldsText: string;
  state: string;
}

interface PreparedDirectoryEntry {
  allText: string;
  aliases: readonly string[];
  brand: string;
  cities: ReadonlySet<string>;
  facilities: PreparedFacility[] | null;
  identityText: string;
  states: ReadonlySet<string>;
}

const preparedEntryCache = new WeakMap<ClinicalProviderDirectoryEntry, PreparedDirectoryEntry>();

function padNormalized(value: string): string {
  return value ? ` ${value} ` : " ";
}

function prepareDirectoryEntry(entry: ClinicalProviderDirectoryEntry): PreparedDirectoryEntry {
  const cached = preparedEntryCache.get(entry);
  if (cached) return cached;
  const brand = normalizeSearchText(entry.brandName);
  const aliases = entry.aliases.map(normalizeSearchText);
  const rawIdentityText = normalizeDirectoryText([entry.brandName, ...entry.aliases].join(" "));
  const cities = new Set<string>();
  const states = new Set<string>();
  const parts: string[] = [rawIdentityText];
  for (let i = 0; i < entry.facilities.length; i += 1) {
    const facility = entry.facilities[i]!;
    const city = normalizeSearchText(facility.city);
    if (city) cities.add(city);
    const state = normalizeSearchText(facility.state);
    if (state) states.add(state);
    if (facility.name) parts.push(facility.name);
    if (facility.city) parts.push(facility.city);
    if (facility.state) parts.push(facility.state);
    if (facility.postalCode) parts.push(facility.postalCode);
    if (facility.aliases?.length) parts.push(...facility.aliases);
    if (facility.street?.length) parts.push(...facility.street);
  }
  const prepared: PreparedDirectoryEntry = {
    allText: padNormalized(normalizeDirectoryText(parts.join(" "))),
    aliases,
    brand,
    cities,
    facilities: null,
    identityText: padNormalized(rawIdentityText),
    states,
  };
  preparedEntryCache.set(entry, prepared);
  return prepared;
}

function prepareEntryFacilities(
  entry: ClinicalProviderDirectoryEntry,
  prepared: PreparedDirectoryEntry,
): readonly PreparedFacility[] {
  if (prepared.facilities) return prepared.facilities;
  prepared.facilities = entry.facilities.map((facility) => {
    const rawFields = facilityFields(facility);
    const fields = rawFields.map((field) => padNormalized(normalizeDirectoryText(field)));
    const searchFields = rawFields.map(normalizeSearchText);
    return {
      city: normalizeSearchText(facility.city),
      fields,
      fieldsText: padNormalized(rawFields.map(normalizeDirectoryText).filter(Boolean).join(" ")),
      searchFields,
      searchFieldsText: padNormalized(searchFields.filter(Boolean).join(" ")),
      state: normalizeSearchText(facility.state),
    };
  });
  return prepared.facilities;
}

function isWithinFiftyMileBox(origin: DirectoryPoint, coordinate: DirectoryPoint): boolean {
  return Math.abs(coordinate[0] - origin[0]) <= 0.75 && Math.abs(coordinate[1] - origin[1]) <= 2.5;
}

function facilityDistance(
  origin: DirectoryPoint | null,
  coordinate: DirectoryPoint | null | undefined,
  nearbyOnly: boolean,
): number {
  if (!origin || !coordinate) return Infinity;
  if (nearbyOnly && !isWithinFiftyMileBox(origin, coordinate)) return Infinity;
  return milesBetween(origin, coordinate);
}

function scoreRankedFacility(
  facility: PreparedFacility,
  input: { city: string; query: string; state: string },
  missingFromIdentity: readonly string[],
): number {
  let score = 0;
  if (input.query) {
    if (facility.searchFields.some((field) => field.includes(input.query))) score += 100;
    if (missingFromIdentity.length === 0 || paddedContainsEveryToken(facility.searchFieldsText, missingFromIdentity)) {
      score += 80;
    }
  }
  if (input.city && facility.city === input.city) score += 30;
  if (input.state && facility.state === input.state) score += 20;
  return score;
}

function rankFacilities(input: SearchSelectors & { entry: ClinicalProviderDirectoryEntry }, origin: DirectoryPoint | null) {
  const { inLocality } = input;
  if (inLocality) return input.entry.facilities.filter(site => inLocality(site.city, site.state))
    .map(facility => ({ facility, miles: Infinity }));
  const nearbyOnly = Boolean(origin && !input.query && !input.city && !input.state);
  const matchTokens = input.query
    ? input.query.split(" ").filter(Boolean).map((token) => (token.length <= 2 ? ` ${token} ` : token))
    : [];
  const prepared = nearbyOnly ? null : prepareDirectoryEntry(input.entry);
  const preparedFacilities = prepared ? prepareEntryFacilities(input.entry, prepared) : null;
  const missingFromIdentity = prepared && matchTokens.length
    ? matchTokens.filter((token) => !prepared.identityText.includes(token))
    : [];
  const rows: { facility: ClinicalProviderFacility; index: number; score: number; miles: number }[] = [];
  for (let index = 0; index < input.entry.facilities.length; index += 1) {
    const facility = input.entry.facilities[index]!;
    const miles = facilityDistance(origin, facility.coordinate, nearbyOnly);
    if (nearbyOnly) {
      if (miles <= 50) rows.push({ facility, index, score: 0, miles });
      continue;
    }
    const score = scoreRankedFacility(preparedFacilities![index]!, input, missingFromIdentity);
    if (!origin || score > 0) rows.push({ facility, index, score, miles });
  }
  return rows.sort((left, right) => right.score - left.score || left.miles - right.miles || left.index - right.index);
}

function scoreEntryIdentity(
  prepared: PreparedDirectoryEntry,
  query: string,
  partialQueryAllowed: boolean,
): number {
  const { brand, aliases } = prepared;
  if (brand === query || aliases.includes(query)) return 100;
  if (!partialQueryAllowed) return 0;
  if (brand.startsWith(query) || aliases.some((alias) => alias.startsWith(query))) return 60;
  if (brand.includes(query) || aliases.some((alias) => alias.includes(query))) return 35;
  return 0;
}

function scoreEntryFacilities(
  preparedFacilities: readonly PreparedFacility[],
  matchTokens: readonly string[],
  missingFromIdentity: readonly string[],
): number {
  let hasFieldMatch = false;
  let hasCombinedMatch = missingFromIdentity.length === 0;
  for (let i = 0; i < preparedFacilities.length; i += 1) {
    const facility = preparedFacilities[i]!;
    if (!hasCombinedMatch && paddedContainsEveryToken(facility.fieldsText, missingFromIdentity)) {
      hasCombinedMatch = true;
    }
    if (!hasFieldMatch && paddedContainsEveryToken(facility.fieldsText, matchTokens)) {
      hasFieldMatch = facility.fields.some((field) => paddedContainsEveryToken(field, matchTokens));
    }
    if (hasFieldMatch && hasCombinedMatch) break;
  }
  return (hasFieldMatch ? 30 : 0) + (hasCombinedMatch ? 25 : 0);
}

function scoreDirectoryEntry(input: SearchSelectors & {
  entry: ClinicalProviderDirectoryEntry;
  matchTokens: readonly string[];
  partialQueryAllowed: boolean;
}): number {
  const { inLocality } = input;
  if (inLocality) return Number(input.entry.facilities.some(site => inLocality(site.city, site.state)));
  const prepared = prepareDirectoryEntry(input.entry);
  let score = 0;
  if (input.query && paddedContainsEveryToken(prepared.allText, input.matchTokens)) {
    score += scoreEntryIdentity(prepared, input.query, input.partialQueryAllowed);
    const missingFromIdentity = input.matchTokens.filter((token) => !prepared.identityText.includes(token));
    score += scoreEntryFacilities(prepareEntryFacilities(input.entry, prepared), input.matchTokens, missingFromIdentity);
  }
  if (input.city && prepared.cities.has(input.city)) score += 25;
  if (input.state && prepared.states.has(input.state)) score += 15;
  return score;
}

function normalizeSearchText(value: string | null | undefined): string {
  return normalizeDirectoryText(value?.trim().slice(0, MAX_SEARCH_TEXT_LENGTH));
}

function normalizeDirectoryText(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function paddedContainsEveryToken(paddedValue: string, matchTokens: readonly string[]): boolean {
  if (matchTokens.length === 0) return false;
  for (let i = 0; i < matchTokens.length; i += 1) {
    if (!paddedValue.includes(matchTokens[i]!)) return false;
  }
  return true;
}

export function normalizeClinicalProviderDirectoryEntryId(value: string): string | null {
  const text = value.trim().toLowerCase();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(text) ? text : null;
}
