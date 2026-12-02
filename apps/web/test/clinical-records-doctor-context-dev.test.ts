import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syntheticEpic, syntheticAthena } from "./clinical-doctor-fixtures";
import { doctorContextQuery, doctorContextQueryHash, lookupDoctorWithContext, lookupClinicalDoctor, matchDoctorWebResults } from "../src/lib/clinical-records/doctor-context-dev";
import { parseDoctorQuery } from "../src/lib/clinical-records/doctor-query";

const mocks = vi.hoisted(() => ({ cache: vi.fn(), upsert: vi.fn(), expired: vi.fn(), deleteMany: vi.fn(), consume: vi.fn(), fetch: vi.fn(),
  rank: vi.fn(), hydrate: vi.fn(), support: vi.fn(), fix: vi.fn(), directory: vi.fn(), athena: vi.fn() }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({ clinicalDoctorLookupCache: {
  findUnique: mocks.cache, upsert: mocks.upsert, findMany: mocks.expired, deleteMany: mocks.deleteMany,
} }) }));
vi.mock("../src/lib/better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume: mocks.consume }) }));
vi.mock("../src/lib/clinical-records/provider-directory-store", () => ({ readClinicalProviderDirectory: mocks.directory }));
vi.mock("../src/lib/clinical-records/athena-directory", () => ({ searchAthenaDirectoryCandidates: mocks.athena }));
vi.mock("../src/lib/clinical-records/doctor-search", () => ({ rankClinicalDoctors: mocks.rank, hydrateRankedDoctors: mocks.hydrate,
  supportedPortalConfidence: mocks.support }));
vi.mock("../src/lib/clinical-records/doctor-name-fix", () => ({ fixDoctorName: mocks.fix }));

const query = parseDoctorQuery({ query: "Marin Vale", city: "Sampleton", state: "MA" });
const input = { query: "Dr. Marin Vale 02108", city: "Sampleton", state: "MA", near: { lat: 42.4, lon: -71.1 } };
const parsed = parseDoctorQuery(input);
const audience = { memberId: "synthetic-member", sourceSystems: ["epic-fhir"] as const };
type Candidate = { confidence: string };
const ranked = (id: string, score: number, portalCandidates: Candidate[] = []) => ({ discovery: { id, portalCandidates }, distance: null, score });
const results = { results: [{ title: "Marin Vale, MD | Copper Birch Health", description: "Dr. Marin Vale at Copper Birch Health in Sampleton MA.", url: "https://untrusted.example.test/profile" }] };
beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv("CONTEXT_DEV_API_KEY", "synthetic-key"); vi.stubGlobal("fetch", mocks.fetch);
  mocks.cache.mockResolvedValue(null); mocks.upsert.mockResolvedValue({}); mocks.expired.mockResolvedValue([]);
  mocks.consume.mockResolvedValue({ allowed: true }); mocks.fetch.mockImplementation(async () => Response.json(results));
  mocks.directory.mockReturnValue({ entries: [syntheticEpic] }); mocks.rank.mockResolvedValue([]); mocks.fix.mockResolvedValue(null);
  mocks.hydrate.mockImplementation(async (items: { discovery: { id: string; portalCandidates: Candidate[] } }[]) =>
    items.map(item => ({ id: item.discovery.id, portals: item.discovery.portalCandidates })));
  mocks.support.mockImplementation((doctor: { portalCandidates: Candidate[] }) =>
    doctor.portalCandidates.some(candidate => candidate.confidence === "high") ? "high" : doctor.portalCandidates.length ? "medium" : null);
  mocks.athena.mockReturnValue([]);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("on-demand context.dev doctor lookup", () => {
  it("constructs identity-independent keys and sends only the sanitized name and coarse place", async () => {
    expect(doctorContextQuery(query)).toBe("marin vale sampleton MA");
    expect(doctorContextQueryHash(parseDoctorQuery(input))).toBe(doctorContextQueryHash(query));
    expect(doctorContextQueryHash(parseDoctorQuery({ ...input, query: "Vale, Marin 90210" }))).toBe(doctorContextQueryHash(query));
    const result = await lookupDoctorWithContext(parsed, "private-synthetic-member");
    expect(result.fallback).toBe("web");
    const [url, options] = mocks.fetch.mock.calls[0]!;
    expect(url).toBe("https://api.context.dev/v1/web/search");
    expect(options).toMatchObject({ method: "POST", redirect: "error", cache: "no-store", headers: { Authorization: "Bearer synthetic-key" } });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(options.body)).toEqual({ query: "marin vale sampleton MA", numResults: 10, descriptionMaxCharacters: 1500 });
    const persisted = JSON.stringify(mocks.upsert.mock.calls);
    for (const forbidden of ["private-synthetic-member", "02108", "42.4", "-71.1", "untrusted.example.test", "description", "synthetic-key", "officeRequestedAt"]) expect(persisted).not.toContain(forbidden);
    expect(mocks.consume).toHaveBeenCalledWith("clinical-doctor:day:private-synthetic-member", { max: 10, window: 86400 });
    expect(mocks.cache.mock.invocationCallOrder[0]).toBeLessThan(mocks.consume.mock.invocationCallOrder[0]!);
    expect(mocks.consume.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.fetch.mock.invocationCallOrder[0]!);
    expect(mocks.fetch.mock.invocationCallOrder[0]).toBeLessThan(mocks.upsert.mock.invocationCallOrder[0]!);
  });

  it("uses a fresh shared cache before API configuration or rate limits", async () => {
    const doctors = matchDoctorWebResults(results, query, [syntheticEpic]);
    mocks.cache.mockResolvedValue({ expiresAt: new Date(Date.now() + 100000), status: "matched", result: { version: 2, doctors } });
    vi.stubEnv("CONTEXT_DEV_API_KEY", "");
    expect(await lookupDoctorWithContext(parsed, "another-synthetic-member")).toEqual({ doctors, fallback: "cache" });
    expect(mocks.fetch).not.toHaveBeenCalled(); expect(mocks.consume).not.toHaveBeenCalled();
  });
  it("ignores expired or malformed cached results and rechecks current server resolution", async () => {
    mocks.cache.mockResolvedValue({ expiresAt: new Date(0), result: { version: 2, doctors: [] } });
    await lookupDoctorWithContext(parsed, "synthetic-member");
    expect(mocks.fetch).toHaveBeenCalledOnce();
    mocks.cache.mockResolvedValue({ expiresAt: new Date(Date.now() + 100000), result: { version: 2, doctors: [], fhirBaseUrl: "https://bad.example.test" } });
    await lookupDoctorWithContext(parsed, "synthetic-member");
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    await lookupClinicalDoctor(input, audience);
    expect(mocks.hydrate).toHaveBeenCalledExactlyOnceWith(expect.any(Array), audience);
  });
  it("recognizes an unsupported office without ever trusting an external endpoint", async () => {
    mocks.fetch.mockResolvedValue(Response.json({ results: [{ title: "Marin Vale, MD | Quartz Fern Clinic", description: "Physician profile and patient portal: https://bad.example.test/fhir", url: "https://bad.example.test/fhir" }] }));
    const result = await lookupDoctorWithContext(parsed, "synthetic-member");
    expect(result.doctors[0]).toMatchObject({ source: "web_lookup", practiceName: "Quartz Fern Clinic", portalCandidates: [] });
    expect(mocks.upsert.mock.calls[0]![0].create.status).toBe("unsupported_office");
    expect(JSON.stringify(result)).not.toContain("https:");
    const expires = mocks.upsert.mock.calls[0]![0].create.expiresAt.getTime() - Date.now();
    expect(expires).toBeGreaterThan(2.9 * 86400000); expect(expires).toBeLessThan(3.1 * 86400000);
  });
  it("accepts exact owned portal hosts, rejects host spoofing and shared vendor hosts", () => {
    const page = (url: string) => ({ results: [{ title: "Dr. Marin Vale", description: "Physician profile", url }] });
    expect(matchDoctorWebResults(page("https://portal.copper-birch.example.test/mychart"), query, [syntheticEpic])[0]!.portalCandidates[0]!.matchBasis).toBe("web_portal_host");
    for (const url of ["https://portal.copper-birch.example.test.evil.test/", "https://evil.test/?url=https://portal.copper-birch.example.test", "https://portal.copper-birch.example.test@evil.test/"]) {
      expect(matchDoctorWebResults(page(url), query, [syntheticEpic])[0]!.portalCandidates).toEqual([]);
    }
    expect(matchDoctorWebResults(page(syntheticAthena.fhirBaseUrl), query, [syntheticAthena,
      { ...syntheticAthena, id: "athena-other", fhirBaseUrl: `${syntheticAthena.fhirBaseUrl}/other` }])[0]!.portalCandidates).toEqual([]);
    expect(matchDoctorWebResults(page(syntheticAthena.fhirBaseUrl), query, [syntheticAthena])[0]!.portalCandidates).toEqual([]);
  });
  it("requires clinician evidence and scoped organization matches", () => {
    expect(matchDoctorWebResults({ results: [{ ...results.results[0]!, title: "Unrelated practice", description: "Copper Birch Health Sampleton MA" }] }, query, [syntheticEpic])).toEqual([]);
    expect(matchDoctorWebResults(results, { ...query, state: "OR" }, [syntheticEpic])[0]!.portalCandidates).toEqual([]);
    expect(matchDoctorWebResults(results, query, [syntheticEpic])[0]!.portalCandidates[0]).toMatchObject({ providerDirectoryEntryId: syntheticEpic.id, confidence: "medium" });
  });
  it("matches an athena practice through bounded directory candidates rather than its shared hostname", async () => {
    mocks.fetch.mockResolvedValue(Response.json({ results: [{ title: "Marin Vale, MD | Silver Meadow Medicine",
      description: "Physician at Silver Meadow Medicine in Sampleton MA.", url: "https://external.example.test/profile" }] }));
    mocks.athena.mockReturnValue([syntheticAthena]);
    const result = await lookupDoctorWithContext(parsed, "synthetic-member");
    expect(mocks.athena).toHaveBeenCalledExactlyOnceWith({ query: "Silver Meadow Medicine", city: "sampleton", state: "MA" });
    expect(result.doctors[0]!.portalCandidates).toEqual([{ providerDirectoryEntryId: syntheticAthena.id, matchBasis: "web_org_name", confidence: "medium" }]);
  });
  it("does not make network calls for absent keys, unsafe inputs, denied budgets, or failed cache reads", async () => {
    vi.stubEnv("CONTEXT_DEV_API_KEY", "");
    expect((await lookupDoctorWithContext(parsed, "synthetic-member")).fallback).toBe("unavailable");
    vi.stubEnv("CONTEXT_DEV_API_KEY", "synthetic-key");
    expect((await lookupDoctorWithContext(parseDoctorQuery({ query: "my cancer doctor" }), "synthetic-member")).fallback).toBe("invalid_query");
    mocks.consume.mockResolvedValue({ allowed: false });
    expect((await lookupDoctorWithContext(parsed, "synthetic-member")).fallback).toBe("rate_limited");
    mocks.cache.mockRejectedValue(new Error("offline"));
    expect((await lookupDoctorWithContext(parsed, "synthetic-member")).fallback).toBe("unavailable");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it.each(["timeout", "http", "bytes", "malformed"])("degrades on %s without caching a transient miss", async failure => {
    if (failure === "timeout") mocks.fetch.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    if (failure === "http") mocks.fetch.mockResolvedValue(new Response("denied", { status: 429 }));
    if (failure === "bytes") mocks.fetch.mockResolvedValue(new Response("x".repeat(128 * 1024 + 1)));
    if (failure === "malformed") mocks.fetch.mockResolvedValue(Response.json({ results: "invalid" }));
    expect((await lookupDoctorWithContext(parsed, "synthetic-member")).fallback).toBe("unavailable");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
  it("caches genuine misses briefly and matches for fourteen days", async () => {
    await lookupDoctorWithContext(parsed, "synthetic-member");
    expect(mocks.upsert.mock.calls[0]![0].create.status).toBe("matched");
    expect(mocks.upsert.mock.calls[0]![0].create.expiresAt.getTime() - Date.now()).toBeGreaterThan(13.9 * 86400000);
    mocks.fetch.mockResolvedValue(Response.json({ results: [] }));
    await lookupDoctorWithContext(parsed, "synthetic-member");
    expect(mocks.upsert.mock.calls[1]![0].create.status).toBe("not_found");
  });
  it("does not call the fallback when local search has a supported high-confidence match", async () => {
    mocks.rank.mockResolvedValue([ranked("cms-synthetic", 4, [{ confidence: "high" }])]);
    expect((await lookupClinicalDoctor(input, audience)).fallback).toBe("not_needed");
    expect(mocks.rank).toHaveBeenCalledExactlyOnceWith(parsed, input.near, audience);
    expect(mocks.cache).not.toHaveBeenCalled(); expect(mocks.fetch).not.toHaveBeenCalled(); expect(mocks.fix).not.toHaveBeenCalled();
  });
  it("retains a supported fallback when the local window is full and does not cache partial searches", async () => {
    mocks.rank.mockResolvedValue(Array.from({ length: 20 }, (_, index) => ranked(`cms-${index}`, 3)));
    mocks.fetch.mockResolvedValue(Response.json({ ...results, partial: true }));
    const response = await lookupClinicalDoctor(input, audience);
    expect(response.status).toBe("matched"); expect(response.doctors).toHaveLength(20);
    expect(response.doctors[0]!.id).toMatch(/^web-/u); expect(mocks.upsert).not.toHaveBeenCalled();
    // A name that matched as typed needs no correction.
    expect(mocks.fix).not.toHaveBeenCalled();
  });
  it("searches the name Luna picked first, and skips the web when that finds the portal", async () => {
    mocks.rank.mockResolvedValueOnce([ranked("cms-other", 1)]).mockResolvedValueOnce([ranked("cms-vale", 4, [{ confidence: "high" }])]);
    mocks.fix.mockResolvedValue({ name: "marin de la vale", lastName: "de la vale" });
    const response = await lookupClinicalDoctor(input, audience);
    expect(mocks.fix).toHaveBeenCalledExactlyOnceWith(parsed, "synthetic-member");
    expect(mocks.rank.mock.calls[1]![0]).toEqual({ ...parsed, name: "marin de la vale", lastName: "de la vale" });
    expect(response).toMatchObject({ status: "matched", fallback: "not_needed" });
    expect(response.doctors.map(doctor => doctor.id)).toEqual(["cms-vale", "cms-other"]);
    expect(mocks.hydrate).toHaveBeenCalledOnce(); expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("searches the web for the picked name when the directory has no portal for it", async () => {
    mocks.rank.mockResolvedValueOnce([]).mockResolvedValueOnce([ranked("cms-vale", 4), ranked("cms-dup", 3)]);
    mocks.fix.mockResolvedValue({ name: "marin juniper vale", lastName: "vale" });
    mocks.fetch.mockResolvedValue(Response.json({ results: [{ ...results.results[0]!, title: "Marin Juniper Vale, MD | Copper Birch Health",
      description: "Dr. Marin Juniper Vale at Copper Birch Health in Sampleton MA." }] }));
    const response = await lookupClinicalDoctor(input, audience);
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body).query).toBe("marin juniper vale sampleton MA");
    expect(response.fallback).toBe("web");
    expect(response.doctors.map(doctor => doctor.id).slice(1)).toEqual(["cms-vale", "cms-dup"]);
    expect(response.doctors[0]!.id).toMatch(/^web-/u);
  });
});
