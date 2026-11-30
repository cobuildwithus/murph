// Offline only. Provider searches never contact context.dev; this script pulls
// brand icons once, checks each match and writes static, content-hashed PNGs.
//
//   pnpm exec tsx --tsconfig apps/web/tsconfig.json --env-file=.env \
//     apps/web/scripts/import-context-dev-provider-logos.ts --max-credits 500
//
// Lookups are cached in sources-context-dev.json (committed provenance) and raw
// responses under .runtime/cache/context-dev-brands (local), so a rerun only
// pays for names it has not checked. --dry-run prints the plan and spends nothing.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";

import { decodeAthenaDirectoryArtifact, type AthenaDirectoryRow } from "../src/lib/clinical-records/athena-directory-snapshot";
import { athenaPracticeId } from "../src/lib/clinical-records/athena-policy";
import { cleanProviderName, directoryDisplayKey, isBarePlaceName, isCodeLikeName, practiceDisplayNames } from "../src/lib/clinical-records/provider-display";

const API = "https://api.context.dev/v1";
const MYCHART = "https://www.mychart.org/cached-api/help/organizations/?locale=en-us&includeOrganizations=1";
const TILE = 144; // The app's largest logo tile is 48 points; 144 pixels covers it at 3x.
const SEARCH_CREDITS = 1;
const RETRIEVE_CREDITS = 10;

// Words every kind of practice uses. A match needs more than these in common.
const GENERIC = new Set(("ambulatory associates association behavioral cancer cardiology care center centers centre child children childrens " +
  "clinic clinics community counseling county dental dentistry dermatology diagnostic diagnostics eye family gastroenterology general " +
  "group gyn gynecology health healthcare heart home hospice hospital hospitals imaging institute internal lab laboratory medical " +
  "medicine memorial mental network neurology nursing ob obgyn obstetrics office oncology ortho orthopaedic orthopaedics orthopedic " +
  "orthopedics partners pediatric pediatrics pharmacy physical physician physicians podiatry practice primary psychiatry radiology " +
  "regional rehab rehabilitation services specialists specialty spine sports surgeons surgery surgical system systems therapy " +
  "urgent urology vascular vision wellness women womens " +
  // Hospital names shared by many unrelated systems.
  "adventist baptist catholic christian good holy lutheran mercy methodist presbyterian sacred saint samaritan st trinity university")
  .split(" "));
// Organizational words a brand's own title may add or drop. A specialty such as
// "Dental" or "Pediatrics" may not: it marks a different practice.
const SUFFIX = new Set(("associates care center clinic clinics group health healthcare hospital hospitals institute medical medicine " +
  "network partners physicians practice services system systems").split(" "));
const STOP = new Set("a and at by dba for in inc ins llc llp lp ltd mychart of pa pc pllc plc the".split(" "));
const PERSON = /\b(?:m\.?d|d\.?o|dpm|dds|dmd|np|pa-c|aprn|fnp|lcsw|lpc|ph\.?d|psyd|d\.?c|o\.?d|crnp|facs|facog)\b\.?(?:\s|,|$)|^dr\.?\s/iu;
const PLATFORM = /(?:^|\.)(?:facebook|linkedin|yelp|healthgrades|zocdoc|vitals|webmd|mapquest|yellowpages|npino|npiprofile|doximity|sharecare|wikipedia|google|instagram|twitter|youtube|bbb|manta|usnews|ratemds|castleconnolly|epic|mychart|athenahealth|cerner|patientportal|nextgen|ochin)\.[a-z]+$/u;
const SHARED_HOSTS = /(?:^|\.)(?:epichosted\.com|ochin\.org|mychart\.com|mychart\.org|cerner\.com|myonlinechart\.org|epicmychart\.com|mychartconnectsites\.org)$/u;

type Logo = { url: string; type: string; mode: string; width: number; height: number };
// portal: the domain is the one the organization's own patient portal runs on, and the title matches.
export type BrandFacts = { domain: string; title: string; state: string | null; city: string | null; portal?: true; logos: Logo[] };
type Lookup = { name: string; checkedAt: string; outcome: string; brand?: BrandFacts };
// rejectedMarks: source images a person rejected on review (a badge, a social-media avatar, a bare shape).
type Provenance = {
  note: string; rejectedMarks?: string[]; lookups: Record<string, Lookup>;
  logos: Record<string, { name: string; domain: string; source: string; method: string }>;
};
// A name without a word of its own ("Lakeside Family Medicine") or of one word ("Baylor") must match the
// brand's city, not just its state: several organizations in one state can share it. cityStates holds
// "city|ST" keys, so a city counts only in its own state.
type Place = { id: string; name: string; states: Set<string>; cityStates: Set<string>; weight: number; stem?: string; cityOnly?: boolean };
type Candidate = { key: string; name: string; group: number; weight: number; hint?: string; places: Place[] };

function tokens(text: string) {
  return directoryDisplayKey(text).split(" ").filter(word => word && !STOP.has(word));
}

/** Words that identify an organization: not generic, not a place it serves. */
function distinctive(text: string, places: ReadonlySet<string>) {
  return new Set(tokens(text).filter(word => !GENERIC.has(word) && !places.has(word) && !/^\d+$/u.test(word)));
}

/** Whether a brand title names the same organization as a directory name. */
export function sameOrganizationName(name: string, title: string, places: ReadonlySet<string> = new Set()): boolean {
  const left = distinctive(name, places);
  const right = distinctive(title, places);
  const a = new Set(tokens(name));
  const b = new Set(tokens(title));
  // "PennState Health" and "Penn State Health" are one name.
  if ([...a].join("") === [...b].join("")) return a.size > 0;
  // Words only one side has must all be organizational, such as "Health" or "Medical Group".
  const loose = [...a].filter(word => !b.has(word)).concat([...b].filter(word => !a.has(word))).every(word => SUFFIX.has(word));
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  const contained = loose && [...small].every(word => large.has(word));
  if (!left.size || !right.size) return contained && small.size > 0 && !left.size && !right.size;
  if (!loose || left.size !== right.size || ![...left].every(word => right.has(word))) return false;
  return [...left].some(word => word.length >= 6) || contained;
}

/** A website that plausibly belongs to the named organization rather than a listing site. */
export function plausibleDomain(domain: string, name: string, places: ReadonlySet<string> = new Set()): boolean {
  const host = domain.toLowerCase().replace(/^www\./u, "");
  if (PLATFORM.test(host) || !/\.(?:com|org|net|edu|us|health|care|gov|co|info|clinic|doctor|md|io|healthcare|hospital)$/u.test(host)) return false;
  const label = host.split(".").slice(0, -1).join("").replace(/[^a-z0-9]/gu, "");
  const words = tokens(name);
  // "Associates in Nephrology" may be "ain" or "an"; either initialism counts.
  const initials = [words, directoryDisplayKey(name).split(" ").filter(Boolean)].map(list => list.map(word => word[0]).join(""));
  if (initials.some(acronym => acronym.length >= 2 && (label === acronym || label.startsWith(acronym) && label.length <= acronym.length + 6))) return true;
  if ([...distinctive(name, places)].some(word => word.length >= 3 && label.includes(word))) return true;
  return words.some(word => word.length >= 5 && label.includes(word)) && words.filter(word => label.includes(word)).length >= 2
    || words.length >= 2 && label.includes(words.slice(0, 2).join(""));
}

/**
 * Square marks to try, best first: marks made for light backgrounds before
 * ones made for dark, icons before logos, larger before smaller. Wide
 * wordmarks are never used; the tile is square.
 */
export function chooseLogos(logos: readonly { url?: string; type?: string; mode?: string; resolution?: { width?: number; height?: number } }[]): Logo[] {
  const usable = logos.flatMap(logo => {
    const width = logo.resolution?.width ?? 0;
    const height = logo.resolution?.height ?? 0;
    if (!logo.url || !/^https:\/\/media\.(?:brand|context)\.dev\//u.test(logo.url)) return [];
    const ratio = width / Math.max(height, 1);
    if (ratio < 0.8 || ratio > 1.25 || Math.min(width, height) < (logo.type === "icon" ? 48 : 64)) return [];
    return [{ url: logo.url, type: logo.type ?? "logo", mode: logo.mode ?? "light", width, height }];
  });
  usable.sort((a, b) => Number(a.mode === "dark") - Number(b.mode === "dark") || Number(b.type === "icon") - Number(a.type === "icon")
    || Math.min(b.width, b.height) - Math.min(a.width, a.height));
  return usable.slice(0, 3);
}

/** The facts behind an accepted logo must place the brand where the directory places the practice. */
export function brandServesPlace(brand: Pick<BrandFacts, "state" | "city" | "portal">, place: Pick<Place, "states" | "cityStates" | "cityOnly">): boolean {
  if (brand.portal) return true;
  const key = brand.city ? directoryDisplayKey(brand.city) : "";
  // Many states have a Springfield: when both sides give a state, the city must be in it.
  const city = Boolean(key) && [...place.cityStates].some(pair => {
    const [placeCity, placeState] = pair.split("|");
    return placeCity === key && (!brand.state || !placeState || placeState === brand.state);
  });
  return place.cityOnly ? city : city || Boolean(brand.state && place.states.has(brand.state));
}

function cityState(city: string | null | undefined, state: string | null | undefined) {
  return `${directoryDisplayKey(city)}|${state?.toUpperCase() ?? ""}`;
}

function domainRoot(host: string) {
  const parts = host.toLowerCase().split(".");
  return parts.slice(parts.at(-2) === "co" || parts.at(-1) === "us" ? -3 : -2).join(".");
}

/** A file this run writes: missing on the first run. A required input is read with readRequired. */
async function readJson<T>(file: string, fallback: T): Promise<T> {
  if (!existsSync(file)) return fallback;
  return JSON.parse(await readFile(file, "utf8")) as T;
}

async function readRequired<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

function sorted<T>(value: Record<string, T>) {
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

/** JSON with one line per entry of each top-level map, so a rerun's diff shows one line per changed lookup. */
function lineJson(value: Record<string, unknown>) {
  const field = ([key, item]: [string, unknown], indent: string): string => `${indent}${JSON.stringify(key)}: ${
    item && typeof item === "object" && !Array.isArray(item)
      ? `{\n${Object.entries(item).map(([inner, entry]) => `${indent}  ${JSON.stringify(inner)}: ${JSON.stringify(entry)}`).join(",\n")}\n${indent}}`
      : JSON.stringify(item)}`;
  return `{\n${Object.entries(value).map(entry => field(entry, "  ")).join(",\n")}\n}\n`;
}

async function boundedBody(response: Response, maximum: number) {
  if (!response.body) throw new Error("Missing response body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maximum) throw new Error("Response exceeded size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * A 144-pixel PNG on white. A transparent mark gets an inset so the tile's
 * rounded corners never clip it. A mark that nearly vanishes on white, such
 * as a white glyph made for dark backgrounds or a few thin strokes, is refused.
 */
export async function renderTile(bytes: Buffer): Promise<Buffer> {
  const svg = /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/u.test(bytes.subarray(0, 512).toString("utf8"));
  const input = sharp(bytes, { density: svg ? 384 : 72, limitInputPixels: 40_000_000 });
  const { isOpaque } = await input.clone().stats();
  const inset = isOpaque ? 0 : Math.round(TILE * 0.12);
  const mark = await input.clone().resize(TILE - inset * 2, TILE - inset * 2, { fit: "contain", background: "#ffffff00" }).png().toBuffer();
  const tile = await sharp({ create: { width: TILE, height: TILE, channels: 3, background: "#ffffff" } })
    .composite([{ input: mark, gravity: "center" }]).png().toBuffer();
  const grey = await sharp(tile).greyscale().raw().toBuffer();
  if (grey.filter(value => value < 230).length < grey.length * 0.06) throw new Error("Mark is too faint on white");
  return sharp(tile).png({ palette: true, quality: 90, compressionLevel: 9, effort: 10 }).toBuffer();
}

// Answers that settle a lookup. Anything else (a bad key, rate limits that outlast the retries, a server
// error) stops or skips the lookup without recording it, so a later run tries again.
const DEFINITIVE = new Set([200, 400, 404, 422]);

export class ContextDev {
  spent = 0;
  remaining = Infinity;
  // Credits held by calls still in flight, so concurrent lookups cannot overrun the cap together.
  private held = 0;
  private inFlight = new Set<Promise<unknown>>();
  constructor(private key: string, private cacheDir: string, private maxCredits: number, private reserve: number,
    private fetchImpl: typeof fetch = fetch) {}

  canSpend(credits: number) {
    const committed = this.spent + this.held + credits;
    return committed <= this.maxCredits && this.remaining - this.held - credits >= this.reserve;
  }

  async call(method: "GET" | "POST", route: string, credits: number, body?: object): Promise<{ status: number; body: Record<string, unknown> }> {
    const cacheFile = path.join(this.cacheDir, createHash("sha256").update(`${method} ${route} ${JSON.stringify(body ?? null)}`).digest("hex").slice(0, 32) + ".json");
    const cached = await readJson<{ status: number; body: Record<string, unknown> } | null>(cacheFile, null).catch(() => null);
    if (cached && DEFINITIVE.has(cached.status)) return cached;
    // A call in flight may turn out free, so wait for it before deciding the budget is spent.
    while (!this.canSpend(credits)) {
      if (!this.inFlight.size) throw new Error("credit-cap");
      await Promise.race(this.inFlight).catch(() => undefined);
    }
    this.held += credits;
    const request = this.send(method, route, cacheFile, body);
    this.inFlight.add(request);
    try {
      return await request;
    } finally {
      this.held -= credits;
      this.inFlight.delete(request);
    }
  }

  private async send(method: string, route: string, cacheFile: string, body?: object) {
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.fetchImpl(`${API}${route}`, {
        method, signal: AbortSignal.timeout(120_000),
        headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const used = Number(response.headers.get("x-credits-used") ?? 0);
      const json = await response.json().catch(() => ({})) as Record<string, unknown>;
      const meta = json.key_metadata as { credits_remaining?: number } | undefined;
      if (typeof meta?.credits_remaining === "number") this.remaining = meta.credits_remaining;
      this.spent += Number.isFinite(used) ? used : 0;
      if (response.status === 429 && attempt < 5) {
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1) + Math.random() * 500));
        continue;
      }
      if (response.status === 402) throw new Error("credits-exhausted");
      if (response.status === 401 || response.status === 403) throw new Error("auth-failed");
      if (!DEFINITIVE.has(response.status)) throw new Error(`status-${response.status}`);
      const result = { status: response.status, body: json };
      await writeFile(cacheFile, JSON.stringify(result));
      return result;
    }
  }
}

/**
 * Renders a source image into a tile. When the image cannot be downloaded, the
 * tile an earlier run made from it is kept, so an outage never unpublishes a
 * verified logo. A mark that renders badly is refused.
 */
async function publishTile(url: string, output: string, earlier?: string): Promise<string | null> {
  let bytes: Buffer;
  try {
    const image = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: "error" });
    if (!image.ok || !image.headers.get("content-type")?.startsWith("image/")) throw new Error("Unavailable image");
    bytes = await boundedBody(image, 4 * 1024 * 1024);
  } catch {
    return earlier && existsSync(path.join(output, path.basename(earlier))) ? earlier : null;
  }
  try {
    const png = await renderTile(bytes);
    const file = `${createHash("sha256").update(png).digest("hex").slice(0, 24)}.png`;
    await writeFile(path.join(output, file), png);
    return `/clinical-provider-logos/${file}`;
  } catch {
    return null;
  }
}

type SearchHit = { domain?: string; name?: string; country?: string };
const ENTITY_SUFFIX = /[,\s]+(?:inc|llc|pllc|pc|pa|ltd|llp|lp|p\.l\.l\.c|p\.c|p\.a)\.?$/iu;

/** The name without a legal suffix or a parenthetical, for a lookup limited to 30 characters. */
export function lookupName(name: string): string {
  let text = name.replace(/\s*\([^)]*\)\s*/gu, " ").trim();
  while (ENTITY_SUFFIX.test(text)) text = text.replace(ENTITY_SUFFIX, "").trim();
  return text;
}

/**
 * The organization's own portal domain when the directory gives one; else a
 * lookup by name (free when nothing resolves); else, for names too long for
 * that, a search whose hit must already match the name and look like its site.
 */
async function resolveBrand(api: ContextDev, candidate: Candidate, places: ReadonlySet<string>): Promise<Lookup> {
  const checkedAt = new Date().toISOString().slice(0, 10);
  const miss = (outcome: string, brand?: BrandFacts): Lookup => ({ name: candidate.name, checkedAt, outcome, ...(brand ? { brand } : {}) });
  const short = lookupName(candidate.name);
  let request: Record<string, string> | null = null;
  if (candidate.hint && plausibleDomain(candidate.hint, candidate.name, places)) request = { type: "by_domain", domain: candidate.hint };
  else if (short.length >= 3 && short.length <= 30) request = { type: "by_name", name: short, country: "us" };
  else {
    const query = new URLSearchParams({ query: short.slice(0, 100), country: "US" });
    const search = await api.call("GET", `/brand/search?${query}`, SEARCH_CREDITS);
    const hits = (Array.isArray(search.body.results) ? search.body.results : []) as SearchHit[];
    const hit = hits.find(item => item.domain && item.name && (!item.country || item.country === "US")
      && sameOrganizationName(candidate.name, item.name, places) && plausibleDomain(item.domain, candidate.name, places));
    if (!hit) return miss("no-search-match");
    request = { type: "by_domain", domain: hit.domain! };
  }
  const retrieved = await api.call("POST", "/brand/retrieve", RETRIEVE_CREDITS, {
    ...request, timeoutOpts: { milliseconds: 60_000, behavior: "return-partial" },
  });
  const brand = retrieved.body.brand as {
    domain?: string; title?: string; address?: { state_code?: string; city?: string } | null; logos?: Parameters<typeof chooseLogos>[0];
  } | undefined;
  if (retrieved.status !== 200 || !brand?.domain || !brand.title) return miss("brand-not-found");
  const titled = sameOrganizationName(candidate.name, brand.title, places);
  const facts: BrandFacts = {
    domain: brand.domain, title: brand.title, state: brand.address?.state_code?.toUpperCase() ?? null,
    city: brand.address?.city ?? null, ...(titled && candidate.hint === brand.domain ? { portal: true as const } : {}),
    logos: chooseLogos(brand.logos ?? []),
  };
  return { name: candidate.name, checkedAt, outcome: verdict(candidate.name, facts, places), brand: facts };
}

/** "found" when the brand is the same organization and has a square mark; otherwise why not. */
export function verdict(name: string, facts: BrandFacts, places: ReadonlySet<string> = new Set()): string {
  if (!sameOrganizationName(name, facts.title, places)) return "title-mismatch";
  if (!plausibleDomain(facts.domain, name, places)) return "domain-mismatch";
  if (!facts.state && !facts.city && !facts.portal) return "no-address";
  return facts.logos.length ? "found" : "no-square-logo";
}

type DirectoryFile = { entries: Array<{ id: string; brandName: string; policyId: string; fhirBaseUrl: string;
  locations: Array<[string, string | null, string | null, string | null, string[], string[], unknown]> }> };
type Manifest = { entries: Record<string, string>; practices: Record<string, [string, string]> };

/** City names and their words: they describe where a practice is, not who it is. */
function placeWords(directory: DirectoryFile, athena: readonly AthenaDirectoryRow[]) {
  const cities = [
    ...directory.entries.flatMap(entry => entry.locations.map(location => location[1])),
    ...athena.flatMap(([, orgs]) => orgs.flatMap(([, sites]) => sites.map(site => site[0]))),
  ].filter((city): city is string => Boolean(city)).map(city => directoryDisplayKey(city));
  return new Set([...cities, ...cities.flatMap(city => city.split(" ").filter(word => word.length > 2))]);
}

/** MyChart's public directory: each Epic organization's own portal host. */
async function myChartHosts() {
  type Brand = { slgId: string; loginUrl?: string };
  const brands = await fetch(MYCHART, { signal: AbortSignal.timeout(30_000) }).then(response => response.json())
    .then(body => (body as { organizationOptionsByScreenId: Record<string, Brand[]> }).organizationOptionsByScreenId["pick-organization"] ?? [])
    .catch((): Brand[] => []);
  return new Map(brands.flatMap(brand => {
    try { return brand.loginUrl ? [[brand.slgId, new URL(brand.loginUrl).hostname] as const] : []; } catch { return []; }
  }));
}

// Groups, in pull order: 0 Epic without a logo, 1 Epic with only a wide logo and many locations,
// 2 athenahealth portals, 3 the remaining Epic entries.
function epicCandidates(directory: DirectoryFile, logos: { square: Record<string, string>; wide: Record<string, string> },
  hosts: ReadonlyMap<string, string>, places: ReadonlySet<string>, epicMinimum: number): Candidate[] {
  return directory.entries.filter(entry => entry.policyId.startsWith("epic-") && !logos.square[entry.id]).map(entry => {
    const name = cleanProviderName(entry.brandName);
    const host = [hosts.get(entry.id.replace(/^epic-/u, "")), new URL(entry.fhirBaseUrl).hostname]
      .find((value): value is string => Boolean(value) && !SHARED_HOSTS.test(value!));
    const place: Place = {
      id: entry.id, name, weight: entry.locations.length, cityOnly: needsCity(name, places),
      states: new Set(entry.locations.map(location => location[2]?.toUpperCase() ?? "").filter(Boolean)),
      cityStates: new Set(entry.locations.filter(location => location[1]).map(location => cityState(location[1], location[2]))),
    };
    const group = !logos.wide[entry.id] ? 0 : entry.locations.length >= epicMinimum ? 1 : 3;
    return { key: `epic:${entry.id}`, name, group, weight: place.weight, places: [place], ...(host ? { hint: domainRoot(host) } : {}) };
  });
}

function needsCity(name: string, places: ReadonlySet<string>) {
  return !distinctive(name, places).size || tokens(name).length < 2;
}

function athenaCandidates(rows: readonly AthenaDirectoryRow[], places: ReadonlySet<string>): Candidate[] {
  const byName = new Map<string, Candidate>();
  for (const [base, orgs] of rows) {
    const cities = orgs.map(([, sites]) => sites.map(([city]) => city));
    const names = practiceDisplayNames(orgs.map(([name]) => name), cities);
    const name = names[0]!;
    const own = distinctive(name, places).size > 0;
    if (PERSON.test(name) || isBarePlaceName(name, cities[0]) || isCodeLikeName(name) || !own && !tokens(name).some(word => places.has(word))) continue;
    const stem = directoryDisplayKey(name);
    const carrying = orgs.filter((_, index) => ` ${directoryDisplayKey(names[index]!)} `.includes(` ${stem} `));
    const sites = carrying.flatMap(([, sites]) => sites);
    const place: Place = {
      id: athenaPracticeId(base), name, weight: sites.length || 1, stem, cityOnly: needsCity(name, places),
      states: new Set(sites.map(site => site[1].toUpperCase()).filter(Boolean)),
      cityStates: new Set(sites.filter(site => site[0]).map(site => cityState(site[0], site[1]))),
    };
    const candidate = byName.get(stem) ?? { key: `athena:${stem}`, name, group: 2, weight: 0, places: [] };
    candidate.weight += place.weight;
    candidate.places.push(place);
    byName.set(stem, candidate);
  }
  return [...byName.values()];
}

function printPlan(pending: readonly Candidate[]) {
  const byGroup: Record<number, [count: number, locations: number]> = {};
  for (const { group, weight } of pending) byGroup[group] = [(byGroup[group]?.[0] ?? 0) + 1, (byGroup[group]?.[1] ?? 0) + weight];
  console.log(`Unchecked by group (count, locations): ${JSON.stringify(byGroup)}`);
  for (const candidate of pending.slice(0, 40)) console.log(`  ${candidate.group} ${candidate.weight} ${candidate.name}${candidate.hint ? ` (${candidate.hint})` : ""}`);
}

/** Looks candidates up four at a time until the queue or the credit budget runs out. */
async function lookUp(api: ContextDev, pending: readonly Candidate[], lookups: Record<string, Lookup>, places: ReadonlySet<string>) {
  let stopped = "";
  const queue = [...pending];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length && !stopped) {
      const candidate = queue.shift()!;
      try {
        lookups[candidate.key] = await resolveBrand(api, candidate, places);
      } catch (error) {
        const message = error instanceof Error ? error.message : "lookup-failed";
        if (message === "credit-cap" || message === "credits-exhausted" || message === "auth-failed") stopped = message;
        else console.log(`Lookup failed for ${candidate.key}, left for a later run: ${message}`);
      }
    }
  }));
  return stopped;
}

/** The first of the brand's marks that renders legibly and was not rejected on review, published once per source image. */
async function tileFor(brand: BrandFacts, rendered: Map<string, string | null>, output: string, earlier: ReadonlyMap<string, string>) {
  for (const logo of brand.logos) {
    if (!rendered.has(logo.url)) rendered.set(logo.url, await publishTile(logo.url, output, earlier.get(logo.url)));
    const logoPath = rendered.get(logo.url);
    if (logoPath) return { logo, logoPath };
  }
  return null;
}

/** Publishes every accepted place, including those found by earlier runs. Stored lookups are judged again, so a stricter rule needs no new requests. */
async function publish(candidates: readonly Candidate[], provenance: Provenance, places: ReadonlySet<string>, output: string,
  previous: Manifest) {
  const { lookups } = provenance;
  // Each source image's tile from the last run, kept if the image cannot be downloaded now.
  const published = new Map([...Object.entries(previous.entries), ...Object.entries(previous.practices).map(([id, [, logoPath]]) => [id, logoPath] as const)]);
  const earlier = new Map(Object.entries(provenance.logos).flatMap(([id, { source }]) => {
    const logoPath = published.get(id);
    return logoPath ? [[source, logoPath] as const] : [];
  }));
  const manifest: Manifest = { entries: {}, practices: {} };
  const logos: Provenance["logos"] = {};
  // A mark rejected on review counts as unusable, so the brand's next mark is tried.
  const rendered = new Map<string, string | null>((provenance.rejectedMarks ?? []).map(url => [url, null]));
  let rejectedByPlace = 0;
  for (const candidate of candidates) {
    const lookup = lookups[candidate.key];
    if (!lookup?.brand) continue;
    const brand = lookup.brand;
    lookup.outcome = verdict(candidate.name, brand, places);
    const accepted = lookup.outcome === "found" ? candidate.places.filter(place => brandServesPlace(brand, place)) : [];
    rejectedByPlace += lookup.outcome === "found" ? candidate.places.length - accepted.length : 0;
    const tile = accepted.length ? await tileFor(brand, rendered, output, earlier) : null;
    if (!tile) continue;
    // A portal's other practices keep their letter tile: the icon shows beside names carrying the brand.
    const titleKey = directoryDisplayKey(brand.title);
    const titleStem = distinctive(brand.title, places).size > 0;
    for (const place of accepted) {
      if (place.stem === undefined) manifest.entries[place.id] = tile.logoPath;
      else manifest.practices[place.id] = [titleStem && ` ${place.stem} `.startsWith(` ${titleKey} `) ? titleKey : place.stem, tile.logoPath];
      logos[place.id] = { name: place.name, domain: brand.domain, source: tile.logo.url,
        method: `context-dev-${tile.logo.type}${brand.portal ? "-portal-domain" : ""}` };
    }
  }
  return { manifest, logos, rejectedByPlace };
}

function manifestPaths(manifest: Manifest) {
  return [...Object.values(manifest.entries), ...Object.values(manifest.practices).map(([, logoPath]) => logoPath)];
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const dryRun = args.includes("--dry-run");
  const groups = option("--groups")?.split(",").map(Number);
  const key = process.env.CONTEXT_DEV_API_KEY;
  if (!dryRun && !key) throw new Error("Set CONTEXT_DEV_API_KEY, or pass --dry-run.");

  const root = path.resolve(import.meta.dirname, "..");
  const lib = path.join(root, "src/lib/clinical-records");
  const output = path.join(root, "public/clinical-provider-logos");
  const cacheDir = path.resolve(root, "../../.runtime/cache/context-dev-brands");
  await mkdir(cacheDir, { recursive: true });
  const provenanceFile = path.join(output, "sources-context-dev.json");
  const manifestFile = path.join(lib, "provider-logos-context-dev.json");
  const provenance = await readJson<Provenance>(provenanceFile, { note: "", lookups: {}, logos: {} });
  const previous = await readJson<Manifest>(manifestFile, { entries: {}, practices: {} });
  const square = await readRequired<Record<string, string>>(path.join(lib, "provider-logos-square.json"));
  const wide = await readRequired<Record<string, string>>(path.join(lib, "provider-logos.json"));
  const directory = await readRequired<DirectoryFile>(path.join(lib, "provider-directory.v2.json"));
  const athena = decodeAthenaDirectoryArtifact(await readRequired(path.join(lib, "athena-directory.v1.json")));
  if (!directory.entries?.length || !athena.length) throw new Error("A provider directory is empty; refusing to publish.");

  const places = placeWords(directory, athena);
  const epic = epicCandidates(directory, { square, wide }, await myChartHosts(), places, Number(option("--epic-min-locations") ?? 20));
  const candidates = [...epic, ...athenaCandidates(athena, places)]
    .sort((a, b) => a.group - b.group || b.weight - a.weight || a.key.localeCompare(b.key));
  const pending = candidates.filter(candidate => !provenance.lookups[candidate.key] && (!groups || groups.includes(candidate.group)));
  console.log(`Candidates: ${candidates.length} (Epic ${epic.length}). Already checked: ${Object.keys(provenance.lookups).length}. To check now: ${pending.length}.`);
  if (dryRun) return printPlan(pending);

  const api = new ContextDev(key!, cacheDir, Number(option("--max-credits") ?? 0), Number(option("--reserve") ?? 3000));
  const stopped = await lookUp(api, pending, provenance.lookups, places);
  const { manifest, logos, rejectedByPlace } = await publish(candidates, provenance, places, output, previous);
  await writeFile(manifestFile, lineJson({ entries: sorted(manifest.entries), practices: sorted(manifest.practices) }));
  // Remove tiles an earlier run published that no manifest uses any more.
  const used = new Set([...Object.values(wide), ...Object.values(square), ...manifestPaths(manifest)]);
  for (const logoPath of new Set(manifestPaths(previous))) {
    if (!used.has(logoPath) && /^\/clinical-provider-logos\/[a-f0-9]{24}\.png$/u.test(logoPath)) await rm(path.join(output, path.basename(logoPath)), { force: true });
  }
  await writeFile(provenanceFile, lineJson({
    note: `Each PNG is a ${TILE}x${TILE} rendering on white of the listed context.dev brand icon. A lookup is accepted only when the brand title and website match the directory entry and its address shares a state or city with it, or its domain is the organization's own MyChart portal. rejectedMarks lists source images rejected on visual review.`,
    rejectedMarks: [...new Set(provenance.rejectedMarks ?? [])].sort(), lookups: sorted(provenance.lookups), logos: sorted(logos),
  }));
  const outcomes: Record<string, number> = {};
  for (const lookup of Object.values(provenance.lookups)) outcomes[lookup.outcome] = (outcomes[lookup.outcome] ?? 0) + 1;
  console.log(`Spent ${api.spent} credits; ${Number.isFinite(api.remaining) ? api.remaining : "unknown"} remain.${stopped ? ` Stopped: ${stopped}.` : ""}`);
  console.log(`Lookups: ${JSON.stringify(outcomes)}. Places outside the brand's state or city: ${rejectedByPlace}.`);
  console.log(`Published: ${Object.keys(manifest.entries).length} Epic entries, ${Object.keys(manifest.practices).length} athenahealth portals. Unchecked: ${candidates.length - Object.keys(provenance.lookups).length}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
