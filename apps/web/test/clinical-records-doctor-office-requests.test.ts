import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestInputError } from "@murphai/hosted-execution/request-input";
import { syntheticDoctor, syntheticEpic } from "./clinical-doctor-fixtures";
import { clinicalDoctorOfficeKey } from "../src/lib/clinical-records/doctor-office-key";
import { requestClinicalDoctorOffice } from "../src/lib/clinical-records/doctor-office-requests";
import { resolveDoctorDiscoveries, searchClinicalDoctors } from "../src/lib/clinical-records/doctor-search";
import { parseClinicalDoctorOfficeRequestResponse, parseClinicalDoctorSearchResult,
  CLINICAL_DOCTOR_OFFICE_REQUEST_PATH, CLINICAL_DOCTOR_LOOKUP_PATH, CLINICAL_PROVIDER_SEARCH_V4_HEADERS,
} from "../src/lib/clinical-records/client-contracts";
import * as web from "../app/api/clinical-records/providers/office-requests/route";
import * as companion from "../app/api/clinical-records/companion/providers/office-requests/route";

const mocks = vi.hoisted(() => ({ existing: vi.fn(), create: vi.fn(), update: vi.fn(), requests: vi.fn(), doctors: vi.fn(),
  connections: vi.fn(), consume: vi.fn(), send: vi.fn(), webAuth: vi.fn(), bearer: vi.fn(), csrf: vi.fn(), resolve: vi.fn() }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({
  clinicalDoctorOfficeRequest: { findUnique: mocks.existing, create: mocks.create, update: mocks.update, findMany: mocks.requests },
  clinicalRecordConnection: { findMany: mocks.connections },
}) }));
vi.mock("../src/lib/clinical-records/doctor-directory", () => ({ readDoctorDirectory: async (filter: unknown, choose: never) =>
  (await import("./clinical-doctor-fixtures")).chooseDirectoryRows(await mocks.doctors(filter, choose), choose) }));
vi.mock("../src/lib/better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume: mocks.consume }) }));
vi.mock("../src/lib/hosted-onboarding/resend-plain-text-email", () => ({ sendHostedResendPlainTextEmail: mocks.send }));
vi.mock("../src/lib/hosted-onboarding/app-session", () => ({ requireActiveHostedAppSessionFromRequest: mocks.webAuth }));
vi.mock("../src/lib/hosted-onboarding/request-auth", () => ({ requireActiveHostedMemberAuthFromBearerToken: mocks.bearer }));
vi.mock("../src/lib/hosted-onboarding/csrf", () => ({ assertHostedOnboardingMutationOrigin: mocks.csrf }));
vi.mock("../src/lib/clinical-records/provider-directory-store", () => ({ resolveClinicalProviderDirectoryEntry: mocks.resolve,
  resolvePreferredEpicSibling: (entry: unknown) => entry, hashClinicalFhirBaseUrl: (base: string) => `hash:${base}` }));
vi.mock("../src/lib/clinical-records/athena-integration", () => ({ athenaStartsEnabled: () => true }));
vi.mock("../src/lib/clinical-records/oracle-integration", () => ({ oracleSearchEnabled: () => true }));

const memberId = "synthetic-member";
const createdAt = new Date("2026-12-01T12:00:00.000Z");
const input = { doctorDisplayName: "Dr. Marin Vale, MD", npi: "0000000001", practiceName: "Quartz Fern Clinic",
  city: "Sampleton", state: "MA", postalCode: "02108", websiteUrl: "https://clinic.example.test/", matchSource: "cms" as const };
const saved = { ...input, id: "cor_synthetic", memberId, officeKey: clinicalDoctorOfficeKey(input), createdAt, alertSentAt: null };
const audience = { memberId, sourceSystems: ["epic-fhir"] as const };
function request(body: unknown = input) {
  return new Request(`https://www.withmurph.ai${CLINICAL_DOCTOR_OFFICE_REQUEST_PATH}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("RESEND_API_KEY", "synthetic-key"); vi.stubEnv("HOSTED_LINQ_ALERT_EMAIL_FROM", "alerts@example.test");
  vi.stubEnv("HOSTED_LINQ_ALERT_EMAILS", "fallback@example.test"); vi.stubEnv("HOSTED_CLINICAL_OFFICE_REQUEST_ALERT_EMAILS", "offices@example.test");
  vi.stubEnv("MURPH_HOSTED_LOCAL_RESEND_API_BASE_URL", "");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.existing.mockResolvedValue(null); mocks.create.mockImplementation(({ data }) => ({ ...data, createdAt, alertSentAt: null }));
  mocks.update.mockResolvedValue({}); mocks.send.mockResolvedValue({ providerMessageId: "synthetic-mail" });
  mocks.consume.mockResolvedValue({ allowed: true }); mocks.requests.mockResolvedValue([]); mocks.connections.mockResolvedValue([]);
  mocks.doctors.mockResolvedValue([syntheticDoctor({ practiceName: input.practiceName, portalCandidates: [] })]);
  mocks.resolve.mockImplementation(id => id === syntheticEpic.id ? syntheticEpic : null);
  mocks.webAuth.mockResolvedValue({ member: { id: memberId } }); mocks.bearer.mockResolvedValue({ member: { id: memberId } });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("durable office requests", () => {
  it("saves first, sends the exact idempotency key, stamps delivery, then returns a strict receipt", async () => {
    const result = await requestClinicalDoctorOffice(input, memberId);
    expect(result).toEqual({ ok: true, requestId: expect.stringMatching(/^cor_/u), alreadyRequested: false, requestedAt: createdAt.toISOString() });
    expect(parseClinicalDoctorOfficeRequestResponse(result)).toEqual(result);
    expect(mocks.create).toHaveBeenCalledWith({ data: { ...input, id: result.requestId, memberId, officeKey: saved.officeKey } });
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      idempotencyKey: `murph/clinical-office-request/${result.requestId}`, to: ["offices@example.test"], subject: "Murph clinical office request",
    }));
    const email = mocks.send.mock.calls[0]![0];
    for (const value of [memberId, ...Object.values(input), result.requestId, createdAt.toISOString()]) expect(email.text).toContain(value);
    expect(email.html).toBeUndefined(); expect(email.text).not.toContain("synthetic-key");
    expect(mocks.update).toHaveBeenCalledWith({ where: { id: result.requestId }, data: { alertSentAt: expect.any(Date) } });
    expect(mocks.create.mock.invocationCallOrder[0]).toBeLessThan(mocks.send.mock.invocationCallOrder[0]!);
    expect(mocks.send.mock.invocationCallOrder[0]).toBeLessThan(mocks.update.mock.invocationCallOrder[0]!);
    expect(mocks.consume).toHaveBeenCalledExactlyOnceWith(`clinical-office-request:day:${memberId}`, { max: 15, window: 86400 });
  });
  it("deduplicates normalized offices independently of doctor, NPI, postal code and match source", async () => {
    mocks.existing.mockResolvedValue(saved);
    const result = await requestClinicalDoctorOffice({ ...input, doctorDisplayName: "Dr. Ellis Wren", npi: null,
      practiceName: "  QUARTZ   FERN CLÍNIC ", city: "SAMPLETON", state: "ma", postalCode: null, matchSource: "manual" }, memberId);
    expect(result).toEqual({ ok: true, requestId: saved.id, alreadyRequested: true, requestedAt: createdAt.toISOString() });
    expect(mocks.existing).toHaveBeenCalledWith({ where: { memberId_officeKey: { memberId, officeKey: saved.officeKey } } });
    expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.consume).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled();
  });
  it("uses the doctor's NPI, else their name, when practice is absent and separates cities, states and member lookups", async () => {
    const noPractice = { ...input, practiceName: null };
    // A fuller name from a later directory snapshot keeps the same request.
    expect(clinicalDoctorOfficeKey(noPractice)).toBe(clinicalDoctorOfficeKey({ ...noPractice, doctorDisplayName: "Dr. Marin Juniper Vale, MD" }));
    for (const change of [{ npi: "0000000002" }, { city: "Hillstead" }, { state: "OR" }]) {
      expect(clinicalDoctorOfficeKey({ ...noPractice, ...change })).not.toBe(clinicalDoctorOfficeKey(noPractice));
    }
    const noNpi = { ...noPractice, npi: null };
    expect(clinicalDoctorOfficeKey(noNpi)).toBe(clinicalDoctorOfficeKey({ ...noNpi, doctorDisplayName: " dr. marin vale, md " }));
    expect(clinicalDoctorOfficeKey({ ...noNpi, doctorDisplayName: "Dr. Ellis Wren" })).not.toBe(clinicalDoctorOfficeKey(noNpi));
    // A practice name still keys the office, whoever the doctor is.
    expect(clinicalDoctorOfficeKey(input)).toBe(clinicalDoctorOfficeKey({ ...input, npi: "0000000002", doctorDisplayName: "Dr. Ellis Wren" }));
    await requestClinicalDoctorOffice(input, "other-synthetic-member");
    expect(mocks.existing.mock.calls[0]![0].where.memberId_officeKey.memberId).toBe("other-synthetic-member");
  });
  it("returns the unique-constraint winner without sending a second alert", async () => {
    mocks.existing.mockResolvedValueOnce(null).mockResolvedValueOnce(saved);
    mocks.create.mockRejectedValue({ code: "P2002" });
    expect(await requestClinicalDoctorOffice(input, memberId)).toEqual({ ok: true, requestId: saved.id, alreadyRequested: true, requestedAt: createdAt.toISOString() });
    expect(mocks.send).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });
  it("does not hide a failed DB write or a unique conflict without a winner", async () => {
    const error = { code: "P2002" };
    mocks.create.mockRejectedValue(error);
    await expect(requestClinicalDoctorOffice(input, memberId)).rejects.toBe(error);
    mocks.create.mockRejectedValue(new Error("Synthetic database failure"));
    await expect(requestClinicalDoctorOffice(input, memberId)).rejects.toThrow("Synthetic database failure");
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it.each(["unconfigured", "send", "stamp", "config"])("keeps the saved request successful on %s failure with a private warning", async failure => {
    if (failure === "unconfigured") vi.stubEnv("RESEND_API_KEY", "");
    if (failure === "send") mocks.send.mockRejectedValue(new Error("synthetic-sensitive-error"));
    if (failure === "stamp") mocks.update.mockRejectedValue(new Error("synthetic-sensitive-error"));
    if (failure === "config") vi.stubEnv("MURPH_HOSTED_LOCAL_RESEND_API_BASE_URL", "invalid");
    expect(await requestClinicalDoctorOffice(input, memberId)).toMatchObject({ ok: true, alreadyRequested: false });
    expect(mocks.create).toHaveBeenCalledOnce(); expect(console.warn).toHaveBeenCalledOnce();
    const warnings = JSON.stringify(vi.mocked(console.warn).mock.calls);
    for (const value of [memberId, input.doctorDisplayName, "synthetic-key", "synthetic-sensitive-error"]) expect(warnings).not.toContain(value);
    if (failure !== "stamp") expect(mocks.update).not.toHaveBeenCalled();
    if (failure === "unconfigured" || failure === "config") expect(mocks.send).not.toHaveBeenCalled();
  });
  it("falls back to existing operational recipients when the dedicated variable is blank", async () => {
    vi.stubEnv("HOSTED_CLINICAL_OFFICE_REQUEST_ALERT_EMAILS", "  ");
    await requestClinicalDoctorOffice(input, memberId);
    expect(mocks.send.mock.calls[0]![0].to).toEqual(["fallback@example.test"]);
  });
  it("rejects a new request when the daily budget is exhausted, while existing requests still succeed", async () => {
    mocks.consume.mockResolvedValue({ allowed: false, retryAfter: 120 });
    expect((await web.POST(request())).status).toBe(429);
    expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled();
    mocks.existing.mockResolvedValue(saved);
    expect(await (await web.POST(request())).json()).toMatchObject({ ok: true, alreadyRequested: true });
    expect(mocks.consume).toHaveBeenCalledOnce();
  });
});

describe.each([["web", web], ["companion", companion]] as const)("%s office-request route", (name, route) => {
  it("uses the authenticated member and its own auth boundary", async () => {
    const req = request();
    const response = await route.POST(req);
    expect(response.status).toBe(200); expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(parseClinicalDoctorOfficeRequestResponse(await response.json())).toMatchObject({ ok: true, alreadyRequested: false });
    expect(mocks.create.mock.calls[0]![0].data.memberId).toBe(memberId);
    if (name === "web") { expect(mocks.csrf).toHaveBeenCalledWith(req); expect(mocks.webAuth).toHaveBeenCalledWith(req); expect(mocks.bearer).not.toHaveBeenCalled(); }
    else { expect(mocks.bearer).toHaveBeenCalledWith(req); expect(mocks.webAuth).not.toHaveBeenCalled(); expect(mocks.csrf).not.toHaveBeenCalled(); }
  });
  it.each([{}, { ...input, doctorDisplayName: " " }, { ...input, doctorDisplayName: "x".repeat(161) },
    { ...input, doctorDisplayName: "Marin\nBcc: another@example.test" }, { ...input, matchSource: "other" },
    { ...input, memberId: "other" }, { ...input, officeKey: "forged" }, { ...input, alertSentAt: createdAt.toISOString() },
    { ...input, npi: "123" }, { ...input, city: 42 }, { ...input, fhirBaseUrl: "https://untrusted.example.test" },
  ])("rejects invalid input %j", async body => {
    expect((await route.POST(request(body))).status).toBe(400); expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.consume).not.toHaveBeenCalled();
  });
  it.each(["http://clinic.example.test", "https://localhost", "https://x.local/", "https://x.internal/", "https://127.0.0.1/",
    "https://10.1.2.3/", "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://user:pass@clinic.example.test", "https://clinic.example.test:8443",
    "https://./", "https://clinic..test/", "https://-clinic.test/", "invalid",
  ])("rejects unsafe website %s", async websiteUrl => {
    expect((await route.POST(request({ ...input, websiteUrl }))).status).toBe(400); expect(mocks.create).not.toHaveBeenCalled();
  });
  it("accepts omitted nullable fields for a manual office request", async () => {
    expect((await route.POST(request({ doctorDisplayName: "Dr. Marin Vale", matchSource: "manual" }))).status).toBe(200);
    expect(mocks.create.mock.calls[0]![0].data).toMatchObject({ practiceName: null, city: null, websiteUrl: null });
  });
  it("caps bytes, rejects GET, and blocks work after failed auth", async () => {
    expect((await route.POST(request({ ...input, practiceName: "x".repeat(4096) }))).status).toBe(413);
    const get = await route.GET(); expect(get.status).toBe(405); expect(get.headers.get("Allow")).toBe("POST");
    (name === "web" ? mocks.webAuth : mocks.bearer).mockRejectedValueOnce(new RequestInputError("Synthetic auth rejection"));
    expect((await route.POST(request())).status).toBe(400); expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("member-specific requested state", () => {
  it("rehydrates a saved unsupported office on local searches and web cache discoveries in one bounded read", async () => {
    mocks.requests.mockResolvedValue([{ officeKey: saved.officeKey, createdAt }]);
    const local = await searchClinicalDoctors({ query: "Marin Vale" }, audience);
    expect(local[0]).toMatchObject({ source: "cms", officeRequestedAt: createdAt.toISOString(), status: "unsupported_office" });
    expect(parseClinicalDoctorSearchResult(local[0])).toEqual(local[0]);
    expect(mocks.requests).toHaveBeenCalledExactlyOnceWith({
      where: { memberId, officeKey: { in: [saved.officeKey] } }, select: { officeKey: true, createdAt: true }, take: 20,
    });
    const webDiscovery = { id: "web-synthetic", source: "web_lookup" as const, displayName: input.doctorDisplayName,
      npi: null, credentials: null, primarySpecialty: null, practiceName: input.practiceName, street: [],
      city: input.city, state: input.state, postalCode: null, portalCandidates: [] };
    const online = await resolveDoctorDiscoveries([webDiscovery, { ...webDiscovery, id: "web-second", displayName: "Dr. Ellis Wren" }], audience);
    expect(online.map(item => item.officeRequestedAt)).toEqual([createdAt.toISOString(), createdAt.toISOString()]);
    expect(online[0]!.source).toBe("web_lookup");
    expect(mocks.requests.mock.calls[1]![0].where.officeKey.in).toEqual([saved.officeKey]);
    mocks.requests.mockResolvedValue([]);
    expect((await resolveDoctorDiscoveries([webDiscovery], { ...audience, memberId: "other-member" }))[0]!.officeRequestedAt).toBeNull();
    expect(mocks.requests.mock.calls[2]![0].where.memberId).toBe("other-member");
  });
  it("skips request reads for empty or fully supported results and bounds mixed discoveries at twenty", async () => {
    expect(await resolveDoctorDiscoveries([], audience)).toEqual([]);
    mocks.doctors.mockResolvedValue([syntheticDoctor()]);
    const supported = await searchClinicalDoctors({ query: "Marin Vale" }, audience);
    expect(supported[0]).toMatchObject({ status: "matched", officeRequestedAt: null });
    expect(mocks.requests).not.toHaveBeenCalled();
    mocks.doctors.mockResolvedValue(Array.from({ length: 30 }, (_, i) => syntheticDoctor({ id: `doctor-${i}`, portalCandidates: [], practiceName: `Clinic ${i}` })));
    expect(await searchClinicalDoctors({ query: "Marin Vale" }, audience)).toHaveLength(20);
    expect(mocks.requests.mock.calls[0]![0].where.officeKey.in).toHaveLength(20);
  });
  it("exports v4 opt-in and strict response contracts", () => {
    expect(CLINICAL_PROVIDER_SEARCH_V4_HEADERS["X-Clinical-Directory-Version"]).toBe("4");
    expect(CLINICAL_DOCTOR_LOOKUP_PATH).toBe("/api/clinical-records/providers/doctor-lookup");
    const response = { ok: true, requestId: saved.id, alreadyRequested: false, requestedAt: createdAt.toISOString() };
    for (const change of [{ extra: true }, { alreadyRequested: "true" }, { requestedAt: "yesterday" }, { requestId: "https://bad.test" }]) {
      expect(() => parseClinicalDoctorOfficeRequestResponse({ ...response, ...change })).toThrow();
    }
  });
});
