import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/clinical-records/companion/providers/search/route";

vi.mock("@/src/lib/hosted-onboarding/request-auth", () => ({
  requireActiveHostedMemberAuthFromBearerToken: async () => ({ member: { id: "member-discovery" } }),
}));
const findMany = vi.hoisted(() => vi.fn());
const searchClinicalDoctors = vi.hoisted(() => vi.fn());
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({ clinicalRecordConnection: { findMany } }) }));
vi.mock("@/src/lib/clinical-records/doctor-search", () => ({
  ALL_DOCTOR_SOURCE_SYSTEMS: ["epic-fhir", "cerner-fhir", "athena-fhir"],
  searchClinicalDoctors,
}));
vi.mock("@/src/lib/clinical-records/provider-directory.v2.json", async () => {
  const { EPIC_ACQUISITION_POLICY, EPIC_ACQUISITION_POLICY_ID } = await import("@/src/lib/clinical-records/epic-policy");
  const site = (city: string, state: string, coordinate: [number, number] | null = null) =>
    [null, city, state, null, ["9 Orchard Way"], [], coordinate];
  const entry = (brandName: string, locations: ReturnType<typeof site>[]) => ({
    id: "epic-" + brandName.toLowerCase(), brandName, locations, aliases: [],
    fhirBaseUrl: `https://${brandName.toLowerCase()}.example.test/r4`,
    policyId: EPIC_ACQUISITION_POLICY_ID, clientIdEnvironmentKey: "EPIC_SMART_CLIENT_ID",
  });
  return { default: {
    schema: "murph.clinical-provider-directory.v2", version: "sample", sourceBundleSha256: "0".repeat(64),
    generatedAt: "2026-01-01T00:00:00.000Z", policies: [EPIC_ACQUISITION_POLICY],
    entries: [
      entry("Basin", [site("New York", "NJ"), site("New York Mills", "NY")]),
      entry("Bay", [site("San Francisco", "CA", [37.8, -122.4])]),
      entry("Grove", [site("East Bank", "NJ", [40.715, -74])]),
      entry("Rill", [site("West Haven", "NY"), site("New York", "NY", [40.7, -74])]),
    ],
  } };
});

function geo(city: string, state: string, country = "US") {
  return { "x-vercel-ip-city": city, "x-vercel-ip-country-region": state, "x-vercel-ip-country": country };
}

function post(body: unknown, headers: HeadersInit = {}) {
  return POST(new Request("https://app.example.test/api/clinical-records/companion/providers/search", {
    method: "POST", body: JSON.stringify(body), headers,
  }));
}

describe("companion hospital discovery", () => {
  beforeEach(() => {
    vi.stubEnv("VERCEL", "1");
    findMany.mockReset().mockResolvedValue([]);
    searchClinicalDoctors.mockReset().mockResolvedValue([]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("uses the device cell first and returns the closest hospitals with whole-mile labels", async () => {
    const near = { lat: 40.7, lon: -74 };
    const response = await post({ query: "", near }, geo("San%20Francisco", "CA"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ providers: [
      { name: "Rill", place: "New York · less than 1 mi", matchedFacility: { approximateDistanceMiles: 0 } },
      { name: "Grove", place: "East Bank · 1 mi", matchedFacility: { approximateDistanceMiles: 1 } },
    ] });
    const away = await post({ query: "", near: { lat: 31, lon: -97 } }, geo("New%20York", "NY"));
    expect(await away.json()).toEqual({ doctors: [], providers: [] });
    expect(searchClinicalDoctors).not.toHaveBeenCalled();
  });

  it.each([
    ["New%20York", "%4E%59", "Rill", "New York, NY"],
    ["San%20Francisco", "ca", "Bay", "San Francisco, CA"],
  ])("matches only facilities in %s and its state, without distance", async (city, state, name, place) => {
    const response = await post({ query: "" }, geo(city, state, "%55%53"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const { providers } = await response.json();
    expect(providers).toMatchObject([{ name, place }]);
    expect(providers[0].matchedFacility).not.toHaveProperty("approximateDistanceMiles");
  });

  it.each<Record<string, string>>([
    {}, { "x-vercel-ip-country": "US" }, { "x-vercel-ip-city": "New York", "x-vercel-ip-country": "US" },
    geo("New York", "NY", "CA"), geo("New York", "XX"), geo("New York", "NY,CA"),
    geo("%E0%A4%A", "NY"), geo("New%00York", "NY"), geo("New%0AYork", "NY"), geo("New%2CYork", "NY"),
    geo("X".repeat(101), "NY"), geo("%41".repeat(301), "NY"), geo("NoSuchCity", "NY"),
  ])("returns an empty list for unavailable or unmatched network geography (%#)", async headers => {
    const response = await post({ query: "" }, headers);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ doctors: [], providers: [] });
    expect(findMany).not.toHaveBeenCalled();
  });

  it("ignores caller-supplied geo headers on a standalone server", async () => {
    vi.stubEnv("VERCEL", undefined);
    expect(await (await post({ query: "" }, geo("New York", "NY"))).json()).toEqual({ doctors: [], providers: [] });
  });

  it.each([undefined, { lat: 40.7, lon: -74 }])("preserves explicit searches with or without a cell (%#)", async near => {
    const request = { query: "Grove", near };
    const response = await post(request, geo("San%20Francisco", "CA"));
    const result = await response.json();
    expect(result).toEqual(await (await post(request)).json());
    expect(result.providers).toMatchObject([{ name: "Grove", matchedFacility: { city: "East Bank" } }]);
    if (near) expect(result.providers[0].matchedFacility.approximateDistanceMiles).toBe(1);
    else expect(result.providers[0].matchedFacility).not.toHaveProperty("approximateDistanceMiles");
  });

  it("opens a link's place from its provider id alone, and lists nearby hospitals when the id is gone", async () => {
    const linked = await post({ providerId: "epic-grove" }, geo("New%20York", "NY"));
    expect(await linked.json()).toMatchObject({ doctors: [], providers: [{ id: "epic-grove", name: "Grove" }] });
    const gone = await post({ providerId: "epic-gone" }, geo("New%20York", "NY"));
    expect(await gone.json()).toMatchObject({ doctors: [], providers: [{ name: "Rill", place: "New York, NY" }] });
    expect(searchClinicalDoctors).not.toHaveBeenCalled();
  });

  it.each([
    { query: null }, { query: "a".repeat(121) }, { query: "a".repeat(4096) },
    { query: "", near: null }, { query: "", near: { lat: 40.71, lon: -74 } },
    { query: "", near: { lat: 90, lon: -74 } }, { query: "", near: { lat: 40.7, lon: -74, radius: 500 } },
    { query: "", city: "New York" }, { providerId: 7 }, { providerId: "a".repeat(101) },
  ])("rejects invalid request bodies before falling back (%#)", async body => {
    const response = await post(body, geo("New York", "NY"));
    expect(response.status).toBe(400);
    expect(findMany).not.toHaveBeenCalled();
  });

  it.each(["{", "[]"])("requires a JSON object even with usable geo headers (%#)", async body => {
    const response = await POST(new Request("https://app.example.test/api/clinical-records/companion/providers/search", {
      method: "POST", body, headers: geo("New York", "NY"),
    }));
    expect(response.status).toBe(400);
    expect(findMany).not.toHaveBeenCalled();
  });
});
