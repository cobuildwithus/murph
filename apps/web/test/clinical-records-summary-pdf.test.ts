import { beforeEach, expect, test, vi } from "vitest";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { GET } from "@/app/api/clinical-records/companion/summary-pdf/route";

const mocks = vi.hoisted(() => ({ bearer: vi.fn(), check: vi.fn(), load: vi.fn(), refresh: vi.fn() }));
vi.mock("@/src/lib/hosted-onboarding/request-auth", () => ({ requireActiveHostedMemberAuthFromBearerToken: mocks.bearer }));
vi.mock("@/src/lib/health-wins/input-authority", async original => ({
  ...await original<typeof import("@/src/lib/health-wins/input-authority")>(), assertPrivateHealthAuthority: mocks.check,
}));
vi.mock("@/src/lib/device-sync/companion-numbers", () => ({ loadPublishedCompanionMetricReplica: mocks.load }));
vi.mock("@/src/lib/browser-vault/session-handler", () => ({ scheduleBrowserVaultRefresh: mocks.refresh }));
const auth = { member: { id: "signed-in-member" } };
const summary = { name: null, dob: null, sections: [{ heading: "Allergies", rows: [{ label: "Rye", detail: "" }], omitted: 0 }], sources: ["your medical records"] };
const request = () => new Request("https://app.test/api/clinical-records/companion/summary-pdf?memberId=different-member");
beforeEach(() => {
  vi.resetAllMocks();
  mocks.bearer.mockResolvedValue(auth);
  mocks.load.mockResolvedValue({ state: "ready", freshness: "fresh", client: { replica: { medicalSummary: summary } } });
});
test("requires a bearer before reading records and disables caching on denial", async () => {
  mocks.bearer.mockRejectedValue(hostedOnboardingError({ code: "UNAUTHORIZED", httpStatus: 401, message: "Sign in." }));
  const res = await GET(request());
  expect(res.status).toBe(401);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(mocks.load).not.toHaveBeenCalled();
});
test("uses only the bearer member, verifies authority before release, and serves an inline PDF", async () => {
  const res = await GET(request());
  expect(mocks.load).toHaveBeenCalledWith(expect.objectContaining({ memberId: auth.member.id, requestedShards: ["core", "labs"] }));
  expect(mocks.check.mock.calls).toEqual([[auth], [auth]]);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("content-type")).toBe("application/pdf");
  expect(Buffer.from(await res.arrayBuffer()).subarray(0,5).toString()).toBe("%PDF-");
});
test("a revoked session wins over successful rendering", async () => {
  mocks.check.mockResolvedValueOnce(undefined).mockRejectedValueOnce(hostedOnboardingError({
    code: "CONSENT_REQUIRED", httpStatus: 403, message: "Consent required." }));
  expect((await GET(request())).status).toBe(403);
});
test("distinguishes empty records from an unavailable or older replica", async () => {
  mocks.load.mockResolvedValueOnce({ state: "ready", freshness: "fresh", client: { replica: { medicalSummary: { ...summary, sections: [] } } } });
  expect((await GET(request())).status).toBe(404);
  for (const snapshot of [{ state: "unpublished" }, { state: "ready", freshness: "stale", client: { replica: { medicalSummary: summary } } },
    { state: "ready", freshness: "fresh", client: { replica: {} } }]) {
    mocks.load.mockResolvedValueOnce(snapshot);
    const res = await GET(request());
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
  }
  expect(mocks.refresh.mock.calls).toEqual(Array(3).fill([auth.member.id]));
});

test("logs unexpected replica read failures and returns the fixed clinical error", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.load.mockRejectedValue(new Error("synthetic-private-value"));
  const res = await GET(request());
  expect(res.status).toBe(500);
  expect(log).toHaveBeenCalledWith("Clinical Records control-plane request failed.", expect.any(Object));
  expect(JSON.stringify(log.mock.calls)).not.toContain("synthetic-private-value");
  log.mockRestore();
  expect(res.headers.get("cache-control")).toBe("no-store");
  const body = await res.text();
  expect(body).toContain("INTERNAL_ERROR");
  expect(body).not.toContain("synthetic-private-value");
});
