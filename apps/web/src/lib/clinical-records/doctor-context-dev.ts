import "server-only";
import { createHash } from "node:crypto";
import * as z from "@murphai/contracts/zod-runtime";
import { getPrisma } from "../prisma";
import { hostedAuthRateLimitStorage } from "../better-auth/rate-limit";
import { readClinicalProviderDirectory } from "./provider-directory-store";
import { searchAthenaDirectoryCandidates } from "./athena-directory";
import type { ClinicalProviderDirectoryEntry } from "./provider-directory-artifact";
import { normalizeDoctorText, parseDoctorQuery, type DoctorQuery, type DoctorSearchInput } from "./doctor-query";
import { DOCTOR_MATCH_BASES, type DoctorPortalCandidate } from "./doctor-matching";
import { hydrateRankedDoctors, rankClinicalDoctors, supportedPortalConfidence, type DoctorDiscovery, type DoctorSearchAudience,
  type RankedDoctor } from "./doctor-search";
import { fixDoctorName } from "./doctor-name-fix";
import type { ClinicalDoctorLookupResponseContract } from "./client-contracts";
import { cleanProviderName, cleanPlaceText } from "./provider-display";
import { decodeClinicalResponseUtf8, readClinicalResponseBytes } from "./response-bytes";

const candidateSchema = z.object({ providerDirectoryEntryId: z.string().regex(/^[a-z0-9-]{1,120}$/u),
  matchBasis: z.enum(DOCTOR_MATCH_BASES), confidence: z.enum(["high", "medium"]) }).strict();
const optionalText = (max: number) => z.string().min(1).max(max).nullable();
const discoverySchema = z.object({
  source: z.literal("web_lookup"),
  id: z.string().regex(/^[a-z0-9-]{1,120}$/u), npi: z.string().regex(/^\d{10}$/u).nullable(),
  displayName: z.string().min(1).max(160), credentials: optionalText(60), primarySpecialty: optionalText(120),
  practiceName: optionalText(160), street: z.array(z.string().min(1).max(180)).max(4),
  city: optionalText(120), state: optionalText(80), postalCode: optionalText(20),
  portalCandidates: z.array(candidateSchema).max(8),
}).strict();
const cacheSchema = z.object({ version: z.literal(2), doctors: z.array(discoverySchema).max(10) }).strict();
const searchResponseSchema = z.object({ partial: z.boolean().optional(), results: z.array(z.object({
  title: z.string().max(2000), url: z.string().max(4096), description: z.string().max(10_000),
})).max(10) });

export function doctorContextQuery(query: DoctorQuery): string | null {
  if (!query.externalSafe) return null;
  // No raw input, ZIP, location cell, member identity or patient context crosses this boundary.
  return [query.name, query.city, query.state].filter(Boolean).join(" ");
}
export function doctorContextQueryHash(query: DoctorQuery): string {
  return createHash("sha256").update(JSON.stringify(["doctor-v1", query.name, query.city, query.state])).digest("hex");
}

function containsWords(text: string, name: string) {
  return Boolean(name) && ` ${text} `.includes(` ${normalizeDoctorText(name)} `);
}
function host(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password && (!parsed.port || parsed.port === "443") ? parsed.hostname : null;
  } catch { return null; }
}

type WebResult = z.infer<typeof searchResponseSchema>["results"][number];

function directoryHosts(entries: readonly ClinicalProviderDirectoryEntry[]) {
  const hosts = new Map<string, Set<string>>();
  for (const entry of entries) {
    const hostname = host(entry.fhirBaseUrl);
    if (!hostname) continue;
    const bases = hosts.get(hostname) ?? new Set<string>();
    bases.add(entry.fhirBaseUrl); hosts.set(hostname, bases);
  }
  return hosts;
}

function webPracticeName(title: string, query: DoctorQuery): string | null {
  // Keep only a bounded practice label, never raw snippets, URLs or arbitrary result metadata.
  const label = title.split(/\s+[|–—-]\s+|\s*\|\s*/u).map(part => part.trim())
    .find(part => part.length <= 160 && /^[\p{L}\p{M}\s.,'’&()-]+$/u.test(part)
      && /\b(?:clinic|medical|hospital|health|practice|physicians|medicine|cardiology)\b/iu.test(part)
      && !query.name.split(" ").every(word => containsWords(normalizeDoctorText(part), word)));
  return label ? cleanProviderName(label).slice(0, 160) : null;
}

/** Snippets are evidence, never endpoints. A shared vendor hostname cannot identify a practice. */
function webPortalCandidates(result: WebResult, text: string, query: DoctorQuery,
  entries: readonly ClinicalProviderDirectoryEntry[], hosts: ReadonlyMap<string, ReadonlySet<string>>): DoctorPortalCandidate[] {
  const candidates: DoctorPortalCandidate[] = [];
  const urls = [result.url, ...result.description.match(/https:\/\/[^\s<>"')]+/gu) ?? []].slice(0, 10);
  const resultHosts = new Set(urls.map(host).filter(Boolean));
  for (const entry of entries) {
    const names = [entry.brandName, ...entry.aliases, ...entry.facilities.flatMap(place => [place.name, ...place.aliases ?? []])];
    const named = names.some(name => name && normalizeDoctorText(name).length >= 6 && containsWords(text, name));
    const located = entry.facilities.some(place => (!query.state || normalizeDoctorText(place.state) === normalizeDoctorText(query.state))
      && (!query.city || normalizeDoctorText(place.city) === query.city)
      && (Boolean(query.state || query.city) || Boolean(place.city && containsWords(text, place.city) && place.state && containsWords(text, place.state))));
    const hostname = host(entry.fhirBaseUrl);
    const portalHost = entry.sourceSystem === "epic-fhir" && hostname && hosts.get(hostname)?.size === 1 && resultHosts.has(hostname)
      && (!(query.state || query.city) || located);
    if ((named && located) || portalHost) candidates.push({ providerDirectoryEntryId: entry.id,
      matchBasis: portalHost ? "web_portal_host" : "web_org_name", confidence: "medium" });
  }
  return candidates;
}

export function matchDoctorWebResults(value: unknown, query: DoctorQuery, entries: readonly ClinicalProviderDirectoryEntry[]): DoctorDiscovery[] {
  const response = searchResponseSchema.parse(value);
  const hosts = directoryHosts(entries);
  const found = new Map<string, DoctorDiscovery>();
  for (const result of response.results) {
    const text = normalizeDoctorText(`${result.title} ${result.description}`);
    if (!query.name.split(" ").every(word => containsWords(text, word))
      || !/\b(?:dr|md|physician|doctor|clinic|medical|hospital|patient|practice|health|cardiology|medicine)\b/u.test(text)) continue;
    const practiceName = webPracticeName(result.title, query);
    const key = normalizeDoctorText(practiceName) || "unknown";
    const existing = found.get(key);
    const combined = [...existing?.portalCandidates ?? [], ...webPortalCandidates(result, text, query, entries, hosts)];
    found.set(key, {
      id: `web-${createHash("sha256").update(`${doctorContextQueryHash(query)}:${key}`).digest("hex").slice(0, 24)}`,
      source: "web_lookup", npi: null, displayName: cleanProviderName(query.name), credentials: null, primarySpecialty: null, practiceName,
      street: [], city: cleanPlaceText(query.city), state: query.state || null, postalCode: null,
      portalCandidates: [...new Map(combined.map(candidate => [candidate.providerDirectoryEntryId, candidate])).values()]
        .sort((a, b) => a.providerDirectoryEntryId.localeCompare(b.providerDirectoryEntryId)).slice(0, 8),
    });
  }
  return [...found.values()].slice(0, 10);
}

function webDirectoryCandidates(value: unknown, query: DoctorQuery): ClinicalProviderDirectoryEntry[] {
  const results = searchResponseSchema.parse(value).results;
  const names = [...new Set(results.map(result => webPracticeName(result.title, query)).filter((name): name is string => Boolean(name)))].slice(0, 4);
  // Reuse the compact athena index; expanding every practice on each HTTP request is prohibitively expensive.
  const athena = (names.length ? names : [query.name]).flatMap(name => searchAthenaDirectoryCandidates({ query: name, city: query.city, state: query.state }));
  return [...readClinicalProviderDirectory().entries, ...new Map(athena.map(entry => [entry.id, entry])).values()];
}

type ContextResult = { doctors: DoctorDiscovery[]; fallback: ClinicalDoctorLookupResponseContract["fallback"] };
export async function lookupDoctorWithContext(query: DoctorQuery, memberId: string): Promise<ContextResult> {
  const sanitized = doctorContextQuery(query);
  if (!sanitized) return { doctors: [], fallback: "invalid_query" };
  const prisma = getPrisma(), queryHash = doctorContextQueryHash(query), now = new Date();
  // Cache errors fail closed before spending; they do not turn into uncapped provider calls.
  try {
    const cached = await prisma.clinicalDoctorLookupCache.findUnique({ where: { queryHash } });
    if (cached && cached.expiresAt > now) {
      const parsed = cacheSchema.safeParse(cached.result);
      if (parsed.success) return { doctors: parsed.data.doctors, fallback: "cache" };
    }
    const key = process.env.CONTEXT_DEV_API_KEY?.trim();
    if (!key) return { doctors: [], fallback: "unavailable" };
    const limiter = hostedAuthRateLimitStorage(prisma);
    for (const [period, max, window] of [["minute", 3, 60], ["day", 10, 86_400]] as const) {
      const budget = await limiter.consume(`clinical-doctor:${period}:${memberId}`, { max, window });
      if (!budget.allowed) return { doctors: [], fallback: "rate_limited" };
    }
    // All transactions above have finished before the only external request.
    const response = await fetch("https://api.context.dev/v1/web/search", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: sanitized, numResults: 10, descriptionMaxCharacters: 1500 }),
      signal: AbortSignal.timeout(8000), redirect: "error", cache: "no-store",
    });
    if (!response.ok) { await response.body?.cancel(); return { doctors: [], fallback: "unavailable" }; }
    const value: unknown = JSON.parse(decodeClinicalResponseUtf8(await readClinicalResponseBytes(response, 128 * 1024)));
    const doctors = matchDoctorWebResults(value, query, webDirectoryCandidates(value, query));
    if (searchResponseSchema.parse(value).partial) return { doctors, fallback: "web" };
    const result = cacheSchema.parse({ version: 2, doctors });
    const status = doctors.some(doctor => doctor.portalCandidates.length) ? "matched" : doctors.length ? "unsupported_office" : "not_found";
    const expiresAt = new Date(now.getTime() + (status === "matched" ? 14 : 3) * 86_400_000);
    // Separate short writes; neither the raw response nor member-specific projections are stored.
    await prisma.clinicalDoctorLookupCache.upsert({ where: { queryHash },
      create: { queryHash, status, result, expiresAt }, update: { status, result, expiresAt } });
    const expired = await prisma.clinicalDoctorLookupCache.findMany({ where: { expiresAt: { lte: now } }, select: { queryHash: true }, orderBy: { expiresAt: "asc" }, take: 100 });
    if (expired.length) await prisma.clinicalDoctorLookupCache.deleteMany({ where: { queryHash: { in: expired.map(row => row.queryHash) }, expiresAt: { lte: now } } });
    return { doctors, fallback: "web" };
  } catch {
    // Provider errors may embed the query or credential; do not log them or cache a transient miss.
    return { doctors: [], fallback: "unavailable" };
  }
}

export async function lookupClinicalDoctor(input: DoctorSearchInput, audience: DoctorSearchAudience): Promise<ClinicalDoctorLookupResponseContract> {
  const query = parseDoctorQuery(input);
  const settled = (ranked: readonly RankedDoctor[]) => ranked.some(item => supportedPortalConfidence(item.discovery, audience) === "high");
  let local = await rankClinicalDoctors(query, input.near, audience);
  let fallback: ClinicalDoctorLookupResponseContract["fallback"] = "not_needed";
  let web: DoctorDiscovery[] = [];
  if (!settled(local)) {
    // No name matched as typed: ask which directory name was meant, and search that one first.
    let searched = query;
    const fixed = local.some(item => item.score >= 3) ? null : await fixDoctorName(query, audience.memberId);
    if (fixed) {
      searched = { ...query, name: fixed, lastName: fixed.split(" ").at(-1)! };
      local = [...await rankClinicalDoctors(searched, input.near, audience), ...local];
    }
    if (!settled(local)) {
      const external = await lookupDoctorWithContext(searched, audience.memberId);
      fallback = external.fallback;
      web = external.doctors;
    }
  }
  // A full local window of unsupported offices must not hide the fallback's supported portal.
  const supported = (doctor: DoctorDiscovery) => supportedPortalConfidence(doctor, audience) !== null;
  const ordered = [...web.filter(supported).map(discovery => ({ discovery, distance: null })), ...local,
    ...web.filter(doctor => !supported(doctor)).map(discovery => ({ discovery, distance: null }))];
  const unique = [...new Map(ordered.map(item => [item.discovery.id, item])).values()].slice(0, 20);
  const doctors = await hydrateRankedDoctors(unique, audience);
  return { ok: true, status: doctors.some(doctor => doctor.portals.length) ? "matched" : doctors.length ? "unsupported_office" : "not_found", doctors, fallback };
}
