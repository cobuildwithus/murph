import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET } from "../app/api/game/v1/health/time/route";
import { hostedOnboardingError } from "../src/lib/hosted-onboarding/errors";

const { requireAuth, current, consent, consume, read } = vi.hoisted(() => ({
  requireAuth: vi.fn(), current: vi.fn(), consent: vi.fn(), consume: vi.fn(), read: vi.fn(),
}));
vi.mock("../src/lib/game/http/auth", () => ({ requireGameMemberAuth: requireAuth }));
vi.mock("../src/lib/better-auth/native-auth", () => ({ assertHostedNativeMemberAuthCurrentForRead: current }));
vi.mock("../src/lib/browser-vault/authority", () => ({ assertBrowserVaultMemberAuthority: consent }));
vi.mock("../src/lib/better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume }) }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({ $transaction: (work: (tx: object) => unknown) => work({}) }) }));
vi.mock("../src/lib/health-time/read", () => ({ readTime: read }));

const req = new Request("https://unit.example.test/api/game/v1/health/time");
const memberId = "fixture-time-owner";
const denied = () => hostedOnboardingError({ httpStatus: 403, code: "HOSTED_CONSENT_REQUIRED", message: "Consent required." });
beforeEach(() => {
  vi.resetAllMocks();
  requireAuth.mockResolvedValue({ member: { id: memberId } });
  consume.mockResolvedValue({ allowed: true });
  vi.stubEnv("MURPH_GAME_ENABLED", "true");
  vi.stubEnv("MURPH_HEALTH_FEED_MEMBER_IDS", "*");
  vi.stubEnv("MURPH_HEALTH_YOU_MEMBER_IDS", "*");
  vi.stubEnv("MURPH_HEALTH_TIME_MEMBER_IDS", `another, ${memberId} `);
});
afterEach(() => vi.unstubAllEnvs());

it.each(["MURPH_HEALTH_FEED_MEMBER_IDS", "MURPH_HEALTH_YOU_MEMBER_IDS", "MURPH_HEALTH_TIME_MEMBER_IDS"])(
  "returns private 404 before rate limiting or loading when %s excludes the caller", async flag => {
    vi.stubEnv(flag, "");
    const response = await GET(req);
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(consume).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  },
);
it("requires an authenticated member", async () => {
  requireAuth.mockRejectedValue(hostedOnboardingError({ httpStatus: 401, code: "AUTH_REQUIRED", message: "Sign in." }));
  expect((await GET(req)).status).toBe(401);
  expect(consume).not.toHaveBeenCalled();
});
it("spends the member's minute budget before opening health data", async () => {
  consume.mockResolvedValue({ allowed: false });
  expect((await GET(req)).status).toBe(429);
  expect(consume).toHaveBeenCalledWith(`health-time:member:${memberId}`, { max: 60, window: 60 });
  expect(read).not.toHaveBeenCalled();
});
it("serves only the authenticated owner's balance with current authority", async () => {
  const result = { balance: 32, week: 21, today: 13, entries: [{ class: "fixture", day: "2025-03-13", amount: 13 }] };
  read.mockResolvedValue(result);
  const response = await GET(req);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(result);
  expect(read).toHaveBeenCalledWith(memberId, {}, req.signal);
  expect(current).toHaveBeenCalledTimes(2);
  expect(consent).toHaveBeenCalledTimes(2);
});
it("returns the private-health denial on withdrawal before opening the ledger", async () => {
  consent.mockRejectedValue(denied());
  expect((await GET(req)).status).toBe(403);
  expect(read).not.toHaveBeenCalled();
});
it("withholds a loaded balance when consent is withdrawn during the read", async () => {
  read.mockImplementation(() => {
    consent.mockRejectedValue(denied());
    return { balance: 51 };
  });
  const response = await GET(req);
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "HOSTED_CONSENT_REQUIRED" } });
  expect(read).toHaveBeenCalledOnce();
});
