import { hostedClinicalRecordsDirectorySearchResponseSchema } from "@murphai/hosted-execution/clinical-records";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { POST as companionSearch } from "../app/api/clinical-records/companion/providers/search/route";
import { POST as directorySearch } from "../app/api/internal/clinical-records/directory-search/route";
import { medicalRecordsFindUrl } from "@/src/lib/clinical-records/companion-provider-search";

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), searchClinicalDoctors: vi.fn() }));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({ clinicalRecordConnection: { findMany: mocks.findMany } }) }));
vi.mock("@/src/lib/clinical-records/doctor-search", () => ({
  ALL_DOCTOR_SOURCE_SYSTEMS: ["epic-fhir", "cerner-fhir", "athena-fhir"],
  searchClinicalDoctors: mocks.searchClinicalDoctors,
}));
vi.mock("@/src/lib/hosted-execution/cloudflare-callback-auth", () => ({
  requireHostedCloudflareCallbackRequest: async () => "member-directory",
}));
vi.mock("@/src/lib/hosted-mailbox/runtime-access", () => ({ requireHostedRuntimeActiveAccess: async () => undefined }));
vi.mock("@/src/lib/hosted-onboarding/request-auth", () => ({
  requireActiveHostedMemberAuthFromBearerToken: async () => ({ member: { id: "member-directory" } }),
}));
vi.mock("@/src/lib/clinical-records/provider-directory.v2.json", async () => {
  const { EPIC_ACQUISITION_POLICY, EPIC_ACQUISITION_POLICY_ID } = await import("@/src/lib/clinical-records/epic-policy");
  const entry = (id: string, brandName: string, city: string, coordinate: [number, number]) => ({
    id, brandName, aliases: [], fhirBaseUrl: `https://${id}.example.test/r4`,
    policyId: EPIC_ACQUISITION_POLICY_ID, clientIdEnvironmentKey: "EPIC_SMART_CLIENT_ID",
    locations: [[null, city, "ME", null, ["12 Pine Road"], [], coordinate]],
  });
  return { default: {
    schema: "murph.clinical-provider-directory.v2", version: "sample", sourceBundleSha256: "0".repeat(64),
    generatedAt: "2026-12-01T00:00:00.000Z", policies: [EPIC_ACQUISITION_POLICY],
    entries: [
      entry("epic-harbor-valley", "Harbor Valley Health", "Cove", [44.1, -70.2]),
      entry("epic-st-elms", "St. Elm's Children's & Family Care", "Brookline Falls", [44.5, -69.9]),
    ],
  } };
});

const HARBOR_URL = "https://www.withmurph.ai/connect/medical-records#find=Harbor+Valley+Health&provider=epic-harbor-valley";
const FENCE = {
  "x-hosted-runtime-attempt-id": "attempt_directory_1",
  "x-hosted-runtime-lease-generation": "3",
  "x-hosted-runtime-workspace-version": "2",
};

function search(body: unknown, headers: Record<string, string> = FENCE) {
  return directorySearch(new Request("https://join.example.test/api/internal/clinical-records/directory-search", {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers },
  }));
}

function doctor(displayName: string, portals: { id: string; name: string }[], extra: Record<string, string | null> = {}) {
  return {
    id: `cms-${displayName.toLowerCase().replace(/\W+/gu, "-")}`, source: "cms", officeRequestedAt: null, npi: null,
    displayName, credentials: null, primarySpecialty: null, practiceName: null, street: [], city: "Cove", state: "ME",
    postalCode: null, approximateDistanceMiles: null, status: portals.length ? "matched" : "unsupported_office",
    portals: portals.map(portal => ({ ...portal, place: "Cove, ME", logoPath: null, sourceSystem: "epic-fhir",
      possiblyIncludedThrough: null, matchBasis: "practice_location", confidence: "high" })),
    ...extra,
  };
}

beforeEach(() => {
  mocks.findMany.mockReset().mockResolvedValue([]);
  mocks.searchClinicalDoctors.mockReset().mockResolvedValue([]);
});

describe("Murph's records directory search", () => {
  it.each(["Harbor Valley", "Cove", "04210"])("finds a hospital by name, city or ZIP with a link that opens the app on it (%s)", async query => {
    const response = await search({ query });
    expect(response.status).toBe(200);
    const body = hostedClinicalRecordsDirectorySearchResponseSchema.parse(await response.json());
    expect(body.matches[0]).toEqual({ kind: "hospital", name: "Harbor Valley Health", place: "Cove, ME", connectUrl: HARBOR_URL });
  });

  it("names the hospital that holds a doctor's records, and gives no link while the office cannot connect", async () => {
    mocks.searchClinicalDoctors.mockResolvedValue([
      doctor("Rowan Ashby", [{ id: "epic-harbor-valley", name: "Harbor Valley Health" }],
        { primarySpecialty: "Pediatrics", practiceName: "Cove Pediatric Group" }),
      doctor("Quill Ashby", [], { city: "Brookline Falls", primarySpecialty: "" }),
    ]);
    const body = hostedClinicalRecordsDirectorySearchResponseSchema.parse(await (await search({ query: "Ashby" })).json());
    expect(body.matches).toEqual([
      { kind: "doctor", name: "Rowan Ashby", specialty: "Pediatrics", practice: "Cove Pediatric Group", place: "Cove, ME",
        recordsFrom: "Harbor Valley Health", connectUrl: HARBOR_URL },
      { kind: "doctor", name: "Quill Ashby", place: "Brookline Falls, ME" },
    ]);
    expect(mocks.searchClinicalDoctors).toHaveBeenCalledWith({ query: "Ashby" },
      { memberId: "member-directory", sourceSystems: ["epic-fhir", "cerner-fhir", "athena-fhir"] });
  });

  it("opens the same place in the app that Murph linked", async () => {
    const [match] = (await (await search({ query: "St. Elm" })).json()).matches;
    mocks.searchClinicalDoctors.mockClear();
    const fragment = new URLSearchParams(new URL(match.connectUrl).hash.slice(1));
    const response = await companionSearch(new Request("https://app.example.test/api/clinical-records/companion/providers/search", {
      method: "POST", body: JSON.stringify({ query: fragment.get("find"), providerId: fragment.get("provider") }),
    }));
    expect(await response.json()).toMatchObject({ doctors: [], providers: [{ id: "epic-st-elms", name: "St. Elm's Children's & Family Care" }] });
    expect(mocks.searchClinicalDoctors).not.toHaveBeenCalled();
  });

  it("rejects a call without the runtime fence or with a bad query before searching", async () => {
    expect((await search({ query: "Cove" }, {})).status).toBe(401);
    for (const body of [{}, { query: "C" }, { query: "x".repeat(121) }, { query: "Cove", memberId: "member-other" }]) {
      expect((await search(body)).status).toBe(400);
    }
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.searchClinicalDoctors).not.toHaveBeenCalled();
  });
});

describe("the medical records Find link", () => {
  it("form encodes the name so spaces and punctuation survive one decode", () => {
    const name = "St. Elm's Children's & Family Care #2 (North+South)";
    const url = medicalRecordsFindUrl({ id: "epic-st-elms", name });
    expect(url).toBe("https://www.withmurph.ai/connect/medical-records"
      + "#find=St.+Elm%27s+Children%27s+%26+Family+Care+%232+%28North%2BSouth%29&provider=epic-st-elms");
    const fragment = new URLSearchParams(new URL(url).hash.slice(1));
    expect(Object.fromEntries(fragment)).toEqual({ find: name, provider: "epic-st-elms" });
  });

  it("keeps the name short enough for the app's search box", () => {
    const url = medicalRecordsFindUrl({ id: "epic-long", name: `${"Lakeside ".repeat(20)}Clinic` });
    const find = new URLSearchParams(new URL(url).hash.slice(1)).get("find")!;
    expect(find.length).toBeLessThanOrEqual(120);
    expect(find).toBe(find.trim());
  });
});
