import { beforeEach, describe, expect, it, vi } from "vitest";
import { RequestInputError } from "@murphai/hosted-execution/request-input";
import { parseClinicalDoctorLookupResponse, parseClinicalDoctorSearchResult, parseClinicalProviderSearchResponse, parseClinicalProviderSearchV4Response } from "../src/lib/clinical-records/client-contracts";

const mocks = vi.hoisted(() => ({ webAuth: vi.fn(), bearer: vi.fn(), csrf: vi.fn(), providers: vi.fn(), doctors: vi.fn(), lookup: vi.fn() }));
vi.mock("../src/lib/hosted-onboarding/app-session", () => ({ requireActiveHostedAppSessionFromRequest: mocks.webAuth }));
vi.mock("../src/lib/hosted-onboarding/request-auth", () => ({ requireActiveHostedMemberAuthFromBearerToken: mocks.bearer }));
vi.mock("../src/lib/hosted-onboarding/csrf", () => ({ assertHostedOnboardingMutationOrigin: mocks.csrf }));
vi.mock("../src/lib/clinical-records/provider-directory-store", () => ({ searchClinicalProviderDirectory: mocks.providers }));
vi.mock("../src/lib/clinical-records/doctor-search", () => ({ searchClinicalDoctors: mocks.doctors, ALL_DOCTOR_SOURCE_SYSTEMS: ["epic-fhir", "cerner-fhir", "athena-fhir"] }));
vi.mock("../src/lib/clinical-records/doctor-context-dev", () => ({ lookupClinicalDoctor: mocks.lookup }));

import * as webSearch from "../app/api/clinical-records/providers/search/route";
import * as nativeSearch from "../app/api/clinical-records/companion/providers/search/route";
import * as webLookup from "../app/api/clinical-records/providers/doctor-lookup/route";
import * as nativeLookup from "../app/api/clinical-records/companion/providers/doctor-lookup/route";

const doctor = { id: "cms-synthetic", source: "cms", officeRequestedAt: null, npi: "0000000001", displayName: "Dr. Marin Vale, MD", credentials: "MD", primarySpecialty: null,
  practiceName: "Quartz Fern Clinic", street: [], city: "Sampleton", state: "MA", postalCode: "02108", approximateDistanceMiles: null,
  status: "unsupported_office", portals: [] };
const lookup = { ok: true, status: "unsupported_office", doctors: [doctor], fallback: "web" };
function request(body: unknown = { query: "Marin Vale" }, version?: string) {
  return new Request("https://www.withmurph.ai/api/clinical-records/providers/doctor-lookup", { method: "POST",
    headers: { "Content-Type": "application/json", ...(version ? { "X-Clinical-Directory-Version": version } : {}) }, body: JSON.stringify(body) });
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.webAuth.mockResolvedValue({ member: { id: "synthetic-member" } }); mocks.bearer.mockResolvedValue({ member: { id: "synthetic-member" } });
  mocks.csrf.mockReturnValue(undefined); mocks.providers.mockResolvedValue({ directoryVersion: "synthetic-v1", providers: [] });
  mocks.doctors.mockResolvedValue([doctor]); mocks.lookup.mockResolvedValue(lookup);
});

describe("doctor search route compatibility", () => {
  it.each([undefined, "1", "2", "3"])("preserves the exact web %s response and never runs doctor fallback", async version => {
    const response = await webSearch.POST(request(undefined, version));
    const json = await response.json();
    expect(json).toEqual({ ok: true, directoryVersion: "synthetic-v1", providers: [] });
    expect(parseClinicalProviderSearchResponse(json)).toEqual(json);
    expect(mocks.doctors).not.toHaveBeenCalled(); expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.providers.mock.calls[0]![0].includeDistance).toBe(version === "3");
    expect(mocks.providers.mock.calls[0]![1]).toBe(version === "2" || version === "3" ? "synthetic-member" : undefined);
  });
  it("adds Tier-1 doctors only for web v4", async () => {
    const json = await (await webSearch.POST(request(undefined, "4"))).json();
    expect(parseClinicalProviderSearchV4Response(json)).toEqual({ ok: true, directoryVersion: "synthetic-v1", providers: [], doctors: [doctor] });
    expect(() => parseClinicalProviderSearchResponse(json)).toThrow();
    expect(mocks.providers.mock.calls[0]![0].includeDistance).toBe(true);
    expect(mocks.doctors).toHaveBeenCalledWith(expect.objectContaining({ query: "Marin Vale" }), { memberId: "synthetic-member", sourceSystems: ["epic-fhir"] });
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
  it("keeps companion provider projection while adding only local doctors", async () => {
    mocks.providers.mockResolvedValue({ providers: [{ id: "epic-synthetic", brandName: "Copper Birch Health", facilities: [], sourceSystem: "epic-fhir" }] });
    expect(await (await nativeSearch.POST(request())).json()).toEqual({ providers: [{ id: "epic-synthetic", name: "Copper Birch Health", place: "" }], doctors: [doctor] });
    expect(mocks.bearer).toHaveBeenCalledOnce(); expect(mocks.csrf).not.toHaveBeenCalled(); expect(mocks.lookup).not.toHaveBeenCalled();
    expect((await nativeSearch.POST(request({ query: "Marin Vale", fhirBaseUrl: "https://bad.example.test" }))).status).toBe(400);
  });
});

describe.each([["web", webLookup], ["companion", nativeLookup]] as const)("%s doctor lookup", (name, route) => {
  it("uses its own authentication boundary and a strict response", async () => {
    const req = request({ query: "Marin Vale", city: "Sampleton", state: "MA", near: { lat: 42.4, lon: -71.1 } });
    const response = await route.POST(req);
    expect(response.status).toBe(200); expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(parseClinicalDoctorLookupResponse(await response.json())).toEqual(lookup);
    if (name === "web") { expect(mocks.webAuth).toHaveBeenCalledWith(req); expect(mocks.csrf).toHaveBeenCalledWith(req); expect(mocks.bearer).not.toHaveBeenCalled(); }
    else { expect(mocks.bearer).toHaveBeenCalledWith(req); expect(mocks.webAuth).not.toHaveBeenCalled(); expect(mocks.csrf).not.toHaveBeenCalled(); }
  });
  it.each([{ query: "" }, { query: "a".repeat(121) }, { query: 42 }, {}, { query: "Marin Vale", memberId: "other" },
    { query: "Marin Vale", fhirBaseUrl: "https://bad.example.test" }, { query: "Marin Vale", city: 1 },
    { query: "Marin Vale", near: { lat: 42.41, lon: -71.1 } }])("rejects invalid body %j", async body => {
    expect((await route.POST(request(body))).status).toBe(400); expect(mocks.lookup).not.toHaveBeenCalled();
  });
  it("enforces body bytes before invoking lookup and rejects GET", async () => {
    expect((await route.POST(request({ query: "a".repeat(5000) }))).status).toBe(413);
    const get = await route.GET(); expect(get.status).toBe(405); expect(get.headers.get("Allow")).toBe("POST");
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
  it("does not lookup after authentication failure", async () => {
    (name === "web" ? mocks.webAuth : mocks.bearer).mockRejectedValueOnce(new RequestInputError("Synthetic auth rejection."));
    expect((await route.POST(request())).status).toBe(400); expect(mocks.lookup).not.toHaveBeenCalled();
  });
});

describe("strict doctor contracts", () => {
  it("rejects unknown fields, excess results, invalid confidence, URLs and inconsistent statuses", () => {
    expect(parseClinicalDoctorSearchResult(doctor)).toEqual(doctor);
    expect(() => parseClinicalDoctorSearchResult({ ...doctor, source: "manual" })).toThrow();
    expect(() => parseClinicalDoctorSearchResult({ ...doctor, officeRequestedAt: "today" })).toThrow();
    expect(() => parseClinicalDoctorSearchResult({ ...doctor, officeRequestedAt: undefined })).toThrow();
    expect(() => parseClinicalDoctorLookupResponse({ ...lookup, extra: true })).toThrow();
    expect(() => parseClinicalDoctorLookupResponse({ ...lookup, doctors: Array(21).fill(doctor) })).toThrow();
    expect(() => parseClinicalDoctorLookupResponse({ ...lookup, status: "matched" })).toThrow();
    expect(() => parseClinicalDoctorSearchResult({ ...doctor, fhirBaseUrl: "https://bad.example.test" })).toThrow();
    const portal = { id: "epic-synthetic", name: "Copper Birch Health", sourceSystem: "epic-fhir", place: null,
      logoPath: null, possiblyIncludedThrough: null, confidence: "medium", matchBasis: "cms_facility_affiliation" };
    expect(parseClinicalDoctorSearchResult({ ...doctor, status: "matched", portals: [portal] }).portals).toEqual([portal]);
    expect(() => parseClinicalDoctorSearchResult({ ...doctor, status: "matched", portals: [{ ...portal, confidence: "certain" }] })).toThrow();
    expect(() => parseClinicalDoctorSearchResult({ ...doctor, status: "matched", portals: [{ ...portal, logoPath: "https://bad.example.test/logo" }] })).toThrow();
  });
});
