import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "../app/api/game/v1/health/time/classify/route";
import { hostedOnboardingError } from "../src/lib/hosted-onboarding/errors";

const { auth, consent, current, consume, findMany, post } = vi.hoisted(() => ({
  auth: vi.fn(), consent: vi.fn(), current: vi.fn(), consume: vi.fn(), findMany: vi.fn(), post: vi.fn(),
}));
vi.mock("../src/lib/game/http/auth", () => ({ requireGameMemberAuth: auth }));
vi.mock("../src/lib/better-auth/native-auth", () => ({ assertHostedNativeMemberAuthCurrentForRead: current }));
vi.mock("../src/lib/browser-vault/authority", () => ({ assertBrowserVaultMemberAuthority: consent }));
vi.mock("../src/lib/better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume }) }));
vi.mock("openai", () => ({ default: class { post = post; } }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({
  $transaction: (fn: (tx: object) => unknown) => fn({}), healthTimeTaskDecision: { findMany },
}) }));

const request = (body: string) => POST(new Request("https://unit.example.test/api/game/v1/health/time/classify", { method: "POST", body }));
const classify = (text: string) => request(JSON.stringify({ text }));
const deny = (httpStatus: number) => hostedOnboardingError({ httpStatus, code: "DENIED", message: "Unavailable." });
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("MURPH_GAME_ENABLED", "true");
  for (const flag of ["FEED", "YOU", "TIME"]) vi.stubEnv(`MURPH_HEALTH_${flag}_MEMBER_IDS`, "*");
  vi.stubEnv("OPENAI_API_KEY", "fixture-key");
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_KEYS", "v1:" + Buffer.alloc(32, 3).toString("base64"));
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION", "v1");
  auth.mockResolvedValue({ member: { id: "fixture-preview" } });
  findMany.mockResolvedValue([]);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("returns private 404 before reading an excluded member's body", async () => {
  vi.stubEnv("MURPH_HEALTH_TIME_MEMBER_IDS", "");
  const res = await request("invalid json");
  expect(res.status).toBe(404);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(consume).not.toHaveBeenCalled();
});
it("requires sign-in before lookup", async () => {
  auth.mockRejectedValue(deny(401));
  expect((await classify("swimming")).status).toBe(401);
  expect(findMany).not.toHaveBeenCalled();
});
it.each(["", "8".repeat(42), "a".repeat(201), "two\nlines", "ghost pepper"])("rejects invalid task input before lookup", async text => {
  expect((await classify(text)).status).toBe(400);
  expect(findMany).not.toHaveBeenCalled();
  expect(consume).not.toHaveBeenCalled();
});
it("rejects caller-supplied interpretations", async () => {
  expect((await request(JSON.stringify({ text: "swimming", class: "swimming" }))).status).toBe(400);
});
it("serves an exact zero-price class with both authority checks", async () => {
  const res = await classify("Reading");
  expect(await res.json()).toEqual({ catalogVersion: "time-2", class: "reading", unit: "minutes", dose: null });
  expect(consent).toHaveBeenCalledTimes(2);
  expect(consume).not.toHaveBeenCalled();
});
it("withholds an answer on withdrawal during classification", async () => {
  consent.mockResolvedValueOnce(undefined).mockRejectedValueOnce(deny(403));
  expect((await classify("reading")).status).toBe(403);
});
it("returns undecided and suppresses the provider on a budgeted miss", async () => {
  consume.mockResolvedValue({ allowed: false });
  const res = await classify("Row the morning loop");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ decided: false });
  expect(consume).toHaveBeenCalledExactlyOnceWith("health-time-task:member:fixture-preview", { max: 30, window: 86_400 });
  expect(post).not.toHaveBeenCalled();
});
it("keeps typed words and provider errors out of responses and logs", async () => {
  const text = "Fixture paddle around the green buoy";
  const spies = (["error", "warn", "log", "info", "debug"] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
  consume.mockResolvedValue({ allowed: true });
  post.mockRejectedValue(new Error(text));
  expect(await (await classify(text)).json()).toEqual({ decided: false });
  const malformed = await request(`{"text": "${text}`);
  expect(malformed.status).toBe(400);
  expect(await malformed.text()).not.toContain(text);
  expect(JSON.stringify(spies.map(spy => spy.mock.calls))).not.toContain(text);
  expect(JSON.stringify(post.mock.calls)).not.toContain("fixture-preview");
});
